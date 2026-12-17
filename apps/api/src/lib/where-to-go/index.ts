/**
 * Where to go (WS-B, ED_WHERE_TO_GO): the server side. Reads what the pure core
 * needs for ONE conversation (the ED follow-up office's phone and hours, the
 * after-hours reply number, the patient's condition rows, paper warning lines
 * and follow-up phone) once, when the ED context is built, so nothing is looked
 * up later on the way to a page.
 *
 * Switch first: with `ED_WHERE_TO_GO=false` `loadEdWhereToGoInputs` returns
 * undefined and every caller keeps today's wording byte for byte.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { systemSettingsRepository } from '../../../../../packages/storage/src/repositories/system-settings-repository';
import { isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import {
  buildNumbersBlock,
  buildNumbersEntries,
  buildWhereToGoBlock,
  isOfficeOpen,
  loadWhereToGoConfig,
  resolveWhereToGo,
  rowsFor,
  whereToGoConditionIds,
  whereToGoCoverage,
  type NumbersBlockEntry,
  type WhereToGoCoverage,
  type NumbersBlockInput,
  type WhereToGoContact,
  type OfficeHours,
  type WhereToGoLanguage,
  type WhereToGoPlanRow,
  type WhereToGoResult,
} from '../../../../../packages/triage/src/where-to-go';
import type { EdDischargeContext } from '../ed-discharge-protocol.draft';
import type { DischargePaperFacts } from '../../../../../packages/triage/src/paper-facts/types';
import {
  isPaperPoisonHelpContact,
  isPaperPoisonOtherContact,
} from '../../../../../packages/triage/src/paper-facts/render';
import { resolveKbConditions, type EdKbConditionId } from '../ed-knowledge';

const logger = createLogger('where-to-go');

/** The knowledge-bank conditions the where-to-go table has rows for. */
export const WHERE_TO_GO_KB_CONDITIONS: EdKbConditionId[] = [
  'abdominal_pain',
  'low_risk_chest_pain',
  'uti',
  'pyelonephritis',
  'cellulitis',
  'pneumonia',
];

/** Everything one contact needs. Ids, settings and paper text only; no PHI is logged from it. */
export interface EdWhereToGoInputs {
  /** Rows a reported symptom is checked against (bank rows plus the keyed fallback). */
  conditionIds: string[];
  /** Rows the WHERE TO GO block teaches. */
  teachingConditionIds: string[];
  /** The patient's own "return to the ED if" lines. */
  paperWarnings: string[];
  /** Fix round (R1-15): the discharge medicine lines, for entries that need a medicine named. Absent when none. */
  medicines?: string[];
  /**
   * R3 final F-08: the follow-up timeframe or date as the papers give it (a
   * paper-facts visit's window or date, else the parsed follow-up's date).
   * Absent = no timeframe is said.
   */
  followUpWhen?: string;
  /**
   * Fix round (D-P1): the papers-first call plan's own row (FEATURE_ED_CALL_PLAN),
   * set only when the plan has no table row (a generic plan, such as headache
   * papers). The block teaches it and the resolver reads it.
   */
  planRow?: WhereToGoPlanRow;
  /** Null when no hours are set OR no office phone is set: the office is then never offered. */
  officeHours: OfficeHours | null;
  edFollowUpOfficePhone: string | null;
  afterHoursReplyNumber: string | null;
  followUpAppointmentPhone: string | null;
  /**
   * WS-A (paper facts): every phone the FROM THE DISCHARGE PAPERS block prints, so
   * a number read from the papers is in this contact's numbers block. Help numbers
   * in page order; then follow-up offices, pharmacies and other named contacts
   * (labels as printed). Absent when the chart holds no paper facts.
   */
  paperHelp?: NumbersBlockInput['paperHelp'];
  paperFollowUps?: NumbersBlockInput['paperFollowUps'];
  /**
   * WS (paper facts): the contact to name when a reported difficulty is routed
   * to the ED follow-up office or the patient's regular doctor — the papers'
   * questions number and a primary-care follow-up. Absent when the papers give
   * no number (she then keeps today's generic line, never an invented number).
   */
  officeContact?: WhereToGoContact | null;
  doctorContact?: WhereToGoContact | null;
}

export interface WhereToGoSettingsPort {
  getEdFollowUpOfficePhone(): Promise<string | null>;
  getEdFollowUpOfficeHours(): Promise<OfficeHours | null>;
  getEdAfterHoursReplyNumber(): Promise<string | null>;
}

const SETTINGS_TTL_MS = 30_000;
let settingsCache: { at: number; value: { phone: string | null; hours: OfficeHours | null; afterHours: string | null } } | null =
  null;

/** Test seam. */
export function resetWhereToGoSettingsCache(): void {
  settingsCache = null;
}

async function readSettings(port: WhereToGoSettingsPort, now: number) {
  if (settingsCache && now - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
  const [phone, hours, afterHours] = await Promise.all([
    port.getEdFollowUpOfficePhone().catch(() => null),
    port.getEdFollowUpOfficeHours().catch(() => null),
    port.getEdAfterHoursReplyNumber().catch(() => null),
  ]);
  const value = { phone: phone ?? null, hours: (hours as OfficeHours | null) ?? null, afterHours: afterHours ?? null };
  settingsCache = { at: now, value };
  return value;
}

/**
 * The where-to-go inputs for one ED contact, or undefined (switch off, the
 * table did not load, or a lookup failed: callers keep today's wording).
 * Never throws.
 */
export async function loadEdWhereToGoInputs(
  args: {
    edDiagnosis?: string | null;
    /** The knowledge-bank resolution when it already ran (FEATURE_ED_KNOWLEDGE_BANK). */
    kbConditionIds?: readonly string[] | null;
    /** The chart's diagnosis words, used to resolve bank conditions when the bank flag is off. */
    diagnosisText?: string | null;
    /** D-P1: the current call plan's own row; kept only when no table row applies. */
    planRow?: WhereToGoPlanRow | null;
    context: Pick<EdDischargeContext, 'warningSymptoms' | 'followUpAppointment' | 'paperFacts' | 'medications'>;
  },
  deps: { settings?: WhereToGoSettingsPort; now?: () => number } = {}
): Promise<EdWhereToGoInputs | undefined> {
  if (!isEdWhereToGoEnabled()) return undefined;
  try {
    if (!loadWhereToGoConfig()) return undefined;
    const kbConditionIds =
      args.kbConditionIds && args.kbConditionIds.length > 0
        ? [...args.kbConditionIds]
        : resolveKbConditions({
            edDiagnosis: args.edDiagnosis ?? null,
            diagnosisText: args.diagnosisText ?? '',
            enabled: WHERE_TO_GO_KB_CONDITIONS,
          });
    const ids = whereToGoConditionIds({ kbConditionIds, edDiagnosis: args.edDiagnosis ?? null });
    const settings = await readSettings(deps.settings ?? systemSettingsRepository, (deps.now ?? Date.now)());
    return {
      conditionIds: ids.resolving,
      teachingConditionIds: ids.teaching,
      paperWarnings: (args.context.warningSymptoms ?? []).filter((w) => typeof w === 'string' && w.trim()),
      ...medicinesFrom(args.context),
      ...followUpWhenFrom(args.context),
      ...(args.planRow && ids.teaching.length === 0 && ids.resolving.length === 0 ? { planRow: args.planRow } : {}),
      officeHours: settings.phone ? settings.hours : null,
      edFollowUpOfficePhone: settings.phone,
      afterHoursReplyNumber: settings.afterHours,
      followUpAppointmentPhone: args.context.followUpAppointment?.phone?.trim() || null,
      ...paperNumbersFrom(args.context.paperFacts?.facts),
      ...whereToGoContactsFrom(args.context.paperFacts?.facts),
    };
  } catch (error) {
    logger.warn('Where-to-go inputs unavailable; today\'s wording applies', {
      callflowEvent: 'ed.where_to_go.inputs_unavailable',
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** R3 final F-08: the papers' follow-up timeframe or date (paper facts first), spread only when known. */
export function followUpWhenFrom(
  context: Pick<EdDischargeContext, 'followUpAppointment' | 'paperFacts'> | undefined
): { followUpWhen?: string } {
  // Paper facts only while PAPER_FACTS is on (switch off = the context as if it had none).
  const visit = isPaperFactsEnabled()
    ? context?.paperFacts?.facts?.followUps?.find((f) => f.kind === 'visit' && (f.window || f.date))
    : undefined;
  const fromPapers = visit ? (visit.window ?? [visit.date, visit.time].filter(Boolean).join(' ')) : undefined;
  const raw = (fromPapers ?? context?.followUpAppointment?.date ?? '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length > 80) return {};
  return { followUpWhen: raw };
}

/** The discharge medicine lines, spread only when there are any (so other inputs stay key-for-key). */
function medicinesFrom(context: Pick<EdDischargeContext, 'medications'> | undefined): { medicines?: string[] } {
  const medicines = (context?.medications ?? []).filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
  return medicines.length > 0 ? { medicines } : {};
}

/**
 * WS-A (paper facts): the numbers block entries for every phone the papers block
 * prints, labels and phones exactly as stored (page-checked). `paperHelp` holds
 * the help numbers; `paperFollowUps` the follow-up offices, the pharmacies and
 * the other named contacts. A list with nothing in it is left off. A poison
 * center on the papers is left out (WS-A, program invariant 2): the block lists
 * only Poison Control's fixed number, and the papers block prints that one.
 */
/** A follow-up/contact label that reads as the patient's primary-care doctor. */
const PRIMARY_CARE_LABEL = /\b(primary care|pcp|internal medicine|family medicine|family practice|general practice)\b/i;

/**
 * WS (paper facts): the contact to name after a routed-difficulty line.
 * - the ED follow-up office → the papers' "questions/results" number;
 * - the regular doctor → a primary-care follow-up visit that carries a number.
 * Paper-only and gated by PAPER_FACTS, so with the switch off (or no number on
 * the papers) the reply keeps today's generic wording — never an invented number.
 */
export function whereToGoContactsFrom(
  facts: DischargePaperFacts | undefined
): Pick<EdWhereToGoInputs, 'officeContact' | 'doctorContact'> {
  if (!facts || !isPaperFactsEnabled()) return {};
  const out: Pick<EdWhereToGoInputs, 'officeContact' | 'doctorContact'> = {};
  const questions = facts.helpContacts.find((h) => h.purpose === 'questions' && h.phone?.trim());
  if (questions) out.officeContact = { label: questions.label, phone: questions.phone };
  const pcp = facts.followUps.find(
    (f) =>
      f.kind === 'visit' &&
      f.phone?.trim() &&
      PRIMARY_CARE_LABEL.test([f.provider, f.department, f.title].filter(Boolean).join(' '))
  );
  if (pcp?.phone) out.doctorContact = { label: pcp.provider ?? pcp.department ?? pcp.title ?? 'your regular doctor', phone: pcp.phone };
  return out;
}

export function paperNumbersFrom(
  facts: DischargePaperFacts | undefined
): Pick<EdWhereToGoInputs, 'paperHelp' | 'paperFollowUps'> {
  if (!facts) return {};
  const paperHelp = facts.helpContacts
    .filter((h) => !isPaperPoisonHelpContact(h))
    .map((h) => ({ label: h.label, phone: h.phone }));
  const paperFollowUps = [
    ...facts.followUps.flatMap((f) =>
      f.phone ? [{ label: f.provider ?? f.department ?? f.title ?? f.place ?? 'Follow-up', phone: f.phone }] : []
    ),
    ...facts.pharmacies.flatMap((p) => (p.phone ? [{ label: p.name, phone: p.phone }] : [])),
    ...facts.otherContacts
      .filter((o) => !isPaperPoisonOtherContact(o))
      .map((o) => ({ label: o.place ? `${o.name}, ${o.place}` : o.name, phone: o.phone })),
  ];
  return {
    ...(paperHelp.length > 0 ? { paperHelp } : {}),
    ...(paperFollowUps.length > 0 ? { paperFollowUps } : {}),
  };
}

/**
 * Polish round 5 (verification read N-03): the papers carry a WHERE TO GET HELP
 * number for questions, the same test the papers block's rule variants use
 * (the first `questions` help contact with a phone). Paper facts only while
 * PAPER_FACTS is on.
 */
export function papersQuestionsNumber(context: Pick<EdDischargeContext, 'paperFacts'> | undefined): boolean {
  if (!isPaperFactsEnabled()) return false;
  const help = context?.paperFacts?.facts?.helpContacts ?? [];
  return help.some((c) => c.purpose === 'questions' && typeof c.phone === 'string' && c.phone.trim().length > 0);
}

/** The numbers every contact may say (6.2.2). */
export function numbersEntriesFor(inputs: EdWhereToGoInputs, language: WhereToGoLanguage, channel: 'voice' | 'sms'): NumbersBlockEntry[] {
  return buildNumbersEntries(numbersInput(inputs, language, channel));
}

function numbersInput(inputs: EdWhereToGoInputs, language: WhereToGoLanguage, channel: 'voice' | 'sms'): NumbersBlockInput {
  return {
    language,
    channel,
    ...(inputs.paperHelp ? { paperHelp: inputs.paperHelp } : {}),
    ...(inputs.paperFollowUps ? { paperFollowUps: inputs.paperFollowUps } : {}),
    edFollowUpOfficePhone: inputs.edFollowUpOfficePhone,
    afterHoursReplyNumber: inputs.afterHoursReplyNumber,
    followUpAppointmentPhone: inputs.followUpAppointmentPhone,
  };
}

/** The numbers block for this contact. */
export function numbersBlockFor(inputs: EdWhereToGoInputs, language: WhereToGoLanguage, channel: 'voice' | 'sms'): string {
  return buildNumbersBlock(numbersInput(inputs, language, channel));
}

/** The WHERE TO GO teaching block for this contact (every ED patient; null only when the table did not load). */
export function whereToGoBlockFor(
  inputs: EdWhereToGoInputs,
  options: {
    language: WhereToGoLanguage;
    setting: 'in_ed' | 'at_home';
    channel?: 'voice' | 'sms';
    now?: Date;
    pointToRedFlagLists?: boolean;
    /** R3 final F-07: the at-home chest check (or the symptom check) runs on this call. */
    chestCheck?: boolean;
    /** R3 final duplicate 9: the module renders the expected course itself. */
    omitExpected?: boolean;
    /** Polish round 5 (N-03): their papers carry a WHERE TO GET HELP number for questions. */
    papersQuestionsNumber?: boolean;
  }
): string | null {
  const config = loadWhereToGoConfig();
  if (!config) return null;
  return buildWhereToGoBlock(config, {
    ...(options.papersQuestionsNumber ? { papersQuestionsNumber: true } : {}),
    conditionIds: inputs.teachingConditionIds,
    paperWarnings: inputs.paperWarnings,
    ...(inputs.planRow ? { planRow: inputs.planRow } : {}),
    ...(inputs.followUpWhen ? { followUpWhen: inputs.followUpWhen } : {}),
    language: options.language,
    setting: options.setting,
    officeOpenNow: isOfficeOpen(inputs.officeHours, options.now ?? new Date()),
    officeHoursSet: Boolean(inputs.officeHours && Array.isArray(inputs.officeHours.weekly) && inputs.officeHours.weekly.length > 0),
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.pointToRedFlagLists ? { pointToRedFlagLists: true } : {}),
    ...(options.chestCheck ? { chestCheck: true } : {}),
    ...(options.omitExpected ? { omitExpected: true } : {}),
  });
}

/** Where to send the patient for what they just reported (pure apart from the clock default). */
export function resolveForContact(
  inputs: EdWhereToGoInputs,
  options: {
    symptom: string;
    todayTier?: 'red' | 'yellow' | 'green' | 'unclear';
    setting: 'in_ed' | 'at_home';
    language: WhereToGoLanguage;
    channel: 'voice' | 'sms';
    now?: Date;
  }
): WhereToGoResult {
  return resolveWhereToGo({
    conditionIds: inputs.conditionIds,
    paperWarnings: inputs.paperWarnings,
    ...(inputs.officeContact ? { officeContact: inputs.officeContact } : {}),
    ...(inputs.doctorContact ? { doctorContact: inputs.doctorContact } : {}),
    ...(inputs.medicines ? { medicines: inputs.medicines } : {}),
    ...(inputs.planRow ? { planRow: inputs.planRow } : {}),
    ...(inputs.followUpWhen ? { followUpWhen: inputs.followUpWhen } : {}),
    symptom: options.symptom,
    now: options.now ?? new Date(),
    officeHours: inputs.officeHours,
    setting: options.setting,
    language: options.language,
    channel: options.channel,
    ...(options.todayTier ? { todayTier: options.todayTier } : {}),
  });
}

/**
 * The inputs a prompt renders from when the context builder did not resolve
 * any (a hand-built context, a preview): no settings, the chart's follow-up
 * phone only, so the numbers block still carries 911 and Poison Control.
 */
export function minimalWhereToGoInputs(
  context: Pick<EdDischargeContext, 'warningSymptoms' | 'followUpAppointment' | 'medications' | 'paperFacts'> | undefined
): EdWhereToGoInputs {
  return {
    conditionIds: [],
    teachingConditionIds: [],
    paperWarnings: (context?.warningSymptoms ?? []).filter((w) => typeof w === 'string' && w.trim()),
    ...medicinesFrom(context),
    ...followUpWhenFrom(context),
    officeHours: null,
    edFollowUpOfficePhone: null,
    afterHoursReplyNumber: null,
    followUpAppointmentPhone: context?.followUpAppointment?.phone?.trim() || null,
  };
}

/**
 * The two ED prompt blocks for one call or text (switch checked by the
 * caller): the WHERE TO GO teaching block (null when the patient has no row)
 * and the numbers block (always, with 911 and Poison Control).
 */
export function whereToGoPromptBlocks(options: {
  inputs: EdWhereToGoInputs | undefined;
  context: Pick<EdDischargeContext, 'warningSymptoms' | 'followUpAppointment' | 'paperFacts'> | undefined;
  language: WhereToGoLanguage;
  setting: 'in_ed' | 'at_home';
  channel: 'voice' | 'sms';
  pointToRedFlagLists?: boolean;
  /** R3 final F-07: the at-home chest check (or the symptom check) runs on this call. */
  chestCheck?: boolean;
  /** R3 final duplicate 9: the diagnosis module renders the expected course itself (teach-back v3). */
  omitExpected?: boolean;
  now?: Date;
}): {
  whereToGoBlock: string | null;
  numbersBlock: string;
  /** Fix round (P1-8): every taught row (or the call plan's row) says call 911 (the chest-pain rows). */
  call911Action: boolean;
  /**
   * Fix round (R3 duplicate passage 5): which module red flags the block already
   * teaches (rows and the 911 list); null when it teaches no table row.
   */
  coverage: WhereToGoCoverage | null;
  /**
   * Fix round (R3 P1-11, for WS-C): the taught rows' "expected while they
   * recover" lines in this language; null when no table row is taught (keep the
   * module's own expected course).
   */
  expectedCourse: string[] | null;
} {
  const inputs = options.inputs ?? minimalWhereToGoInputs(options.context);
  const config = loadWhereToGoConfig();
  const teaching = config ? rowsFor(config, inputs.teachingConditionIds) : [];
  const call911Action = teaching.length > 0 ? teaching.every((r) => r.er.actionIs911) : inputs.planRow?.actionIs911 === true;
  const lang = options.language === 'es' ? 'es' : 'en';
  return {
    call911Action,
    coverage: config ? whereToGoCoverage(config, inputs.teachingConditionIds) : null,
    expectedCourse: teaching.length > 0 ? [...new Set(teaching.flatMap((r) => r.expected.map((e) => e.text[lang])))] : null,
    whereToGoBlock: whereToGoBlockFor(inputs, {
      language: options.language,
      setting: options.setting,
      channel: options.channel,
      ...(options.now ? { now: options.now } : {}),
      ...(options.pointToRedFlagLists ? { pointToRedFlagLists: true } : {}),
      ...(options.chestCheck ? { chestCheck: true } : {}),
      ...(options.omitExpected ? { omitExpected: true } : {}),
      ...(papersQuestionsNumber(options.context) ? { papersQuestionsNumber: true } : {}),
    }),
    numbersBlock: numbersBlockFor(inputs, options.language, options.channel),
  };
}
