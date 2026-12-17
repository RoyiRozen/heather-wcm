/**
 * Where to go (WS-B): every patient-facing line and prompt block, in one
 * builder (plan 6.2.2, Appendix C L12, L13, L24). English and Spanish with the
 * same meaning. No em dashes. Never "same-day recheck", "re-checked the same
 * day" or "be seen today".
 *
 * Pure: no clock, no I/O. The table comes in as an argument.
 */
import { FALLBACK_ROW_IDS, rowsFor } from './config';
import { keysMatchText } from './match';
import {
  FIXED_NUMBERS,
  type NumbersBlockEntry,
  type NumbersBlockInput,
  type UnlistedNumberFinding,
  type WhereToGoColumn,
  type WhereToGoConfig,
  type WhereToGoContact,
  type WhereToGoDestination,
  type WhereToGoLanguage,
  type WhereToGoPlanRow,
  type WhereToGoPlanSign,
  type WhereToGoRow,
  type WhereToGoSign,
  type WhereToGoSource,
} from './types';

type Lang = WhereToGoLanguage;
type Channel = 'voice' | 'sms';

const L = <T>(lang: Lang, pair: { en: T; es: T }): T => (lang === 'es' ? pair.es : pair.en);

/** Section names other blocks print with the digits; a reference to them keeps the digits. */
const HEADING_911 = /(RED FLAGS: CALL |SEÑALES DE ALARMA: LLAMAR AL )911/g;

/** 911 as the phone says it ("nine-one-one", the rule in every ED phone prompt) or as written. */
export function say911(text: string, lang: Lang, channel: Channel): string {
  if (channel !== 'voice') return text;
  return text
    .replace(HEADING_911, '$1\u0000')
    .replace(/\b911\b/g, lang === 'es' ? 'nueve-uno-uno' : 'nine-one-one')
    .replace(/\u0000/g, '911');
}

// ---------------------------------------------------------------------------
// Lines for one reported symptom
// ---------------------------------------------------------------------------

const LINES = {
  call911Table: {
    en: 'That is one of the warning signs on your list. Please call 911 now, and do not drive yourself.',
    es: 'Esa es una de las señales de alarma de su lista. Por favor llame al 911 ahora, y no maneje usted mismo.',
  },
  call911Universal: {
    en: 'That needs help right away. Please call 911 now, and do not drive yourself.',
    es: 'Eso necesita ayuda de inmediato. Por favor llame al 911 ahora, y no maneje usted mismo.',
  },
  call911Paper: {
    en: 'Your discharge papers list that as a reason to get help right away. Please call 911 now, and do not drive yourself.',
    es: 'Sus papeles de alta dicen que eso es una razón para buscar ayuda de inmediato. Por favor llame al 911 ahora, y no maneje usted mismo.',
  },
  erTable: {
    en: "That is one of the warning signs on your list. Please go back to the emergency department now. If it becomes severe, or you can't get there safely, call 911.",
    es: 'Esa es una de las señales de alarma de su lista. Por favor regrese a la sala de emergencias ahora. Si se vuelve grave, o si no puede llegar de forma segura, llame al 911.',
  },
  erPaper: {
    en: "Your discharge papers list that as a reason to come back. Please go back to the emergency department now. If it becomes severe, or you can't get there safely, call 911.",
    es: 'Sus papeles de alta dicen que eso es una razón para regresar. Por favor regrese a la sala de emergencias ahora. Si se vuelve grave, o si no puede llegar de forma segura, llame al 911.',
  },
  erOfficeClosed: {
    en: "Please go back to the emergency department about that now. If it becomes severe, or you can't get there safely, call 911.",
    es: 'Por favor regrese a la sala de emergencias por eso ahora. Si se vuelve grave, o si no puede llegar de forma segura, llame al 911.',
  },
  office: {
    en: 'The emergency department follow-up office can help with that. Please call them today.',
    es: 'La oficina de seguimiento de la sala de emergencias le puede ayudar con eso. Por favor llámelos hoy.',
  },
  doctorToday: {
    en: "Please call your regular doctor's office about that today.",
    es: 'Por favor llame hoy al consultorio de su médico de cabecera por eso.',
  },
  doctorRoutine: {
    en: 'Your regular doctor is the right person for that, so please call their office.',
    es: 'Su médico de cabecera es la persona indicada para eso, así que por favor llame a su consultorio.',
  },
  expected: {
    en: 'That can be an expected part of getting better. If it gets worse, or you notice one of your warning signs, go back to the emergency department.',
    es: 'Eso puede ser parte normal de la recuperación. Si empeora, o nota una de sus señales de alarma, regrese a la sala de emergencias.',
  },
  defaultRed: {
    en: 'Please call 911 now, and do not drive yourself.',
    es: 'Por favor llame al 911 ahora, y no maneje usted mismo.',
  },
  // R1-09: one place, then only the 911 contingency (ONE INSTRUCTION, D10).
  defaultYellow: {
    en: "Please call your doctor's office about it today. Call 911 if it becomes severe.",
    es: 'Por favor llame hoy al consultorio de su médico por esto. Llame al 911 si se vuelve grave.',
  },
  // R1-07: an unmatched at-home YELLOW symptom when the ED follow-up office is closed or unset.
  erDefault: {
    en: "Please go back to the emergency department to have that checked. If it becomes severe, or you can't get there safely, call 911.",
    es: 'Por favor regrese a la sala de emergencias para que se lo revisen. Si se vuelve grave, o si no puede llegar de forma segura, llame al 911.',
  },
  // R1-22: the in-ED RED line carries the prompt's "already left" rule too.
  inEdNow: {
    en: 'Please tell your nurse or doctor right now. If you have already left the emergency department, call 911 now.',
    es: 'Por favor dígaselo a su enfermera o a su médico ahora mismo. Si ya salió de la sala de emergencias, llame al 911 ahora.',
  },
  inEdBeforeLeave: {
    en: 'Please tell your nurse or doctor about it now, before you leave.',
    es: 'Por favor dígaselo a su enfermera o a su médico ahora, antes de irse.',
  },
} as const;

/**
 * L17 (D10), the same words as ED_POISON_CONTROL_LINE_EN in
 * apps/api/src/lib/ed-safety-ops/standing-rules.ts (a test pins them equal).
 */
export const POISON_CONTROL_LINE = {
  en: "Please call Poison Control now at 1-800-222-1222. They'll tell you exactly what to do.",
  es: 'Por favor, llame ahora a Control de Envenenamientos (Poison Control) al 1-800-222-1222. Le dirán exactamente qué hacer.',
} as const;

/** Took too much of a medicine (R1-09): the alert after L17 adds no second place. */
const OVERDOSE_WORDS =
  /\b(?:overdos\w*|too\s+(?:many|much)|more\s+than\s+(?:i|they|she|he)\s+(?:should|was\s+supposed)|extra\s+(?:doses?|pills?|tablets?)|doubled?\s+(?:up|the\s+dose|my\s+dose|dose)|took\s+\d+|\d+\s*(?:pills|tablets|capsules)|sobredosis|demasiad[oa]s?|dosis\s+doble)\b/i;
export function namesOverdose(text: string): boolean {
  return OVERDOSE_WORDS.test(text ?? '');
}

const IF_WORSE_DEFAULT = {
  en: 'If it gets worse, go back to the emergency department.',
  es: 'Si empeora, regrese a la sala de emergencias.',
};

/**
 * "On your papers that's {name}, {number}." (or just the number when no name).
 * Pending Brock/Nadine wording review. Returns '' with no real number, so a
 * routed reply never carries a number the papers did not print.
 */
function paperContactClause(contact: WhereToGoContact | null | undefined, lang: Lang): string {
  const phone = contact?.phone?.trim();
  if (!phone) return '';
  const name = contact?.label?.trim();
  if (lang === 'es') {
    return name ? ` En sus papeles, ese es ${name}, ${phone}.` : ` En sus papeles, el número es ${phone}.`;
  }
  return name ? ` On your papers that's ${name}, ${phone}.` : ` On your papers, the number is ${phone}.`;
}

export function lineForResult(input: {
  destination: WhereToGoDestination;
  source: WhereToGoSource;
  column: WhereToGoColumn;
  language: Lang;
  channel: Channel;
  setting: 'in_ed' | 'at_home';
  todayTier?: 'red' | 'yellow' | 'green' | 'unclear';
  say?: { en: string; es: string };
  config: WhereToGoConfig | null;
  /**
   * WS (paper facts): the contact for this destination (office or regular
   * doctor), named after the line. Appended only for those two destinations and
   * only when it carries a real number; in the ED it is never appended.
   */
  contact?: WhereToGoContact | null;
}): string {
  const lang = input.language;
  const ifWorse = L(lang, input.config?.ifWorseGoToEr ?? IF_WORSE_DEFAULT);
  let text: string;
  if (input.setting === 'in_ed') {
    // Invariant 8: in the emergency department, "tell your nurse or doctor now" wins.
    text = L(lang, input.destination === 'call_911' ? LINES.inEdNow : LINES.inEdBeforeLeave);
    return say911(text, lang, input.channel);
  }
  switch (input.destination) {
    case 'call_911':
      text = L(
        lang,
        input.source === 'paper'
          ? LINES.call911Paper
          : input.source === 'default'
            ? LINES.defaultRed
            : input.column === 'universal_911'
              ? LINES.call911Universal
              : LINES.call911Table
      );
      break;
    case 'go_to_er':
      text = L(
        lang,
        input.source === 'paper'
          ? LINES.erPaper
          : input.source === 'default'
            ? LINES.erDefault
            : input.column === 'ed_follow_up_office'
              ? LINES.erOfficeClosed
              : LINES.erTable
      );
      break;
    case 'call_ed_follow_up_office':
      text = `${L(lang, LINES.office)} ${ifWorse}`;
      break;
    case 'call_regular_doctor':
      if (input.source === 'default') text = L(lang, LINES.defaultYellow);
      else if (input.column === 'ed_follow_up_office') text = `${L(lang, LINES.doctorToday)} ${ifWorse}`;
      else text = input.say ? L(lang, input.say) : `${L(lang, LINES.doctorRoutine)} ${ifWorse}`;
      break;
    default:
      text = L(lang, LINES.expected);
  }
  let out = say911(text, lang, input.channel);
  // The paper office/doctor number, after the line, for a routed difficulty.
  if (input.destination === 'call_ed_follow_up_office' || input.destination === 'call_regular_doctor') {
    out += paperContactClause(input.contact, lang);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The WHERE TO GO prompt block (6.2.2, 6.2.4)
// ---------------------------------------------------------------------------

export interface WhereToGoBlockInput {
  /** The rows to teach (whereToGoConditionIds().teaching). Unknown ids are skipped. */
  conditionIds: readonly string[];
  language: Lang;
  setting: 'in_ed' | 'at_home';
  /** The ED follow-up office is open now AND has a phone number. False = closed, unknown hours or no number. */
  officeOpenNow: boolean;
  /**
   * Fix round (P2-3): the office has hours AND a phone number set (open or not
   * right now). In the ED the block teaches for later, so it names each entry's
   * place by this, never by the clock.
   */
  officeHoursSet?: boolean;
  /** At home inside the diagnosis module: the "also" line points to the RED FLAGS lists below. */
  pointToRedFlagLists?: boolean;
  /** Texts get a short reply rule (L24). */
  channel?: Channel;
  /** Fix round (R1-08, P1-17): the patient's own paper warning lines. */
  paperWarnings?: readonly string[];
  /** Fix round (D-P1): the call plan's own row, taught when no table row applies. */
  planRow?: WhereToGoPlanRow;
  /** R3 final F-07: the at-home chest check (or the symptom check) runs on this call. */
  chestCheck?: boolean;
  /** R3 final F-08: the follow-up timeframe or date as their papers give it; absent = no timeframe. */
  followUpWhen?: string;
  /**
   * R3 final duplicate 9: the diagnosis module renders this patient's expected
   * course itself (teach-back v3 with WHERE TO GO's list), so the block leaves
   * its "Expected while they recover" line out.
   */
  omitExpected?: boolean;
  /**
   * Polish round 5 (verification read N-03): their papers carry a WHERE TO GET
   * HELP number for questions (paper facts on). The office entries for a
   * question then name that number (papers rule 7), never their doctor's office.
   */
  papersQuestionsNumber?: boolean;
}

/** A follow-up office entry that is a question (a visit, a test or a culture result), by its English words. */
export function isQuestionOfficeEntry(entry: { text: { en: string } }): boolean {
  return /^Questions\b/.test(entry.text.en.trim());
}

const PAPERS_QUESTIONS_PLACE = {
  en: 'the questions number on their papers (WHERE TO GET HELP), and the emergency department if it gets worse',
  es: 'el número para preguntas de sus papeles (DÓNDE PEDIR AYUDA), y la sala de emergencias si empeora',
};

/** An entry as the start of its own sentence: trailing period dropped, case kept. */
function midSentenceKeepCase(text: string): string {
  return text.replace(/[.\s]+$/, '');
}

/** First letter lowered for a mid-sentence list ("Fever or chills" -> "fever or chills"), acronyms kept. */
function midSentence(text: string): string {
  const t = text.replace(/[.\s]+$/, '');
  return /^[A-ZÁÉÍÓÚÑ](?![A-ZÁÉÍÓÚÑ])/.test(t) ? `${t[0].toLowerCase()}${t.slice(1)}` : t;
}

function sentenceList(items: string[], lang: Lang): string {
  const clean = items.map(midSentence);
  if (clean.length <= 1) return clean.join('');
  const last = clean.pop()!;
  return `${clean.join('; ')}; ${lang === 'es' ? 'y' : 'and'} ${last}`;
}

const MARK_911 = { en: ' (call 911)', es: ' (llame al 911)' };
const MARK_911_AT_END = /\s*\((?:call 911|llame al 911)\)$/;

/** A chest sign where the at-home chest check runs (R3 final F-07): the check decides a live report. */
const CHEST_CHECK_MARK = {
  en: ' (the CHEST CHECK decides one happening now; to teach: call 911, do not drive)',
  es: ' (la REVISIÓN DEL PECHO decide si está pasando ahora; para enseñar: llamar al 911, sin manejar)',
};

/**
 * A sign's text in the block: a chest sign (`call911ByText`) is taught as a 911
 * sign by text and on a call (R3 final F-07, D3), so it carries the mark; where
 * the at-home chest check runs, the mark says the check decides a live report.
 */
function signText(sign: WhereToGoSign, lang: Lang, chestCheck: boolean): string {
  const text = L(lang, sign.text);
  if (!sign.call911ByText || MARK_911_AT_END.test(text)) return text;
  return `${text}${L(lang, chestCheck ? CHEST_CHECK_MARK : MARK_911)}`;
}

/** Does this sign carry the (call 911) mark in this block? */
function isMarked911(sign: WhereToGoSign, chestCheck: boolean): boolean {
  return sign.call911 === true || (sign.call911ByText === true && !chestCheck);
}

/** The deduplicated entries across rows (the shared ones appear once). */
function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)));
}

// ---------------------------------------------------------------------------
// Parts of a sign's words (shared by the 911 check and the coverage below)
// ---------------------------------------------------------------------------

const PART_SPLIT = /[,;]|\bor\b|\bo\b/;
const PART_LEAD = /^\s*(?:especially|including|with|any|a|an|the|new|or|sobre todo|con|una?|el|la|los|las)\s+/i;

/** A sign's words split into its parts (commas, semicolons, "or"), lead words and brackets dropped. */
export function signParts(text: string): string[] {
  return (text ?? '')
    .split(PART_SPLIT)
    .map((p) => p.replace(/\([^)]*\)/g, ' ').replace(PART_LEAD, '').trim())
    .filter((p) => /[a-záéíóúñ]{3,}/i.test(p));
}

/**
 * R3 final F-01 (P0): does ANY part of this sign's words name one of the
 * table's universal 911 signs (stroke, seizure, fainting, confusion,
 * breathing, airway, blue lips, heavy bleeding)? Used for signs that come from
 * outside the table (the patient's papers, a call plan): the whole line is
 * then taught as call 911, because over-triage is the safe direction (lead's
 * decision, recorded in OWED). "Weakness, numbness, trouble speaking, or
 * trouble seeing" and "Confusion, fainting, or a seizure" are; "Fever" is not.
 * Negated words do not count ("fever without confusion"). False without a table.
 */
export function textNamesUniversal911(config: WhereToGoConfig | null | undefined, text: string): boolean {
  const signs = config?.universal911 ?? [];
  if (signs.length === 0 || !text) return false;
  return signParts(text).some((part) => signs.some((u) => keysMatchText(u.keys, part)));
}

const PAPER_LINE_SAYS_911 = /\b(?:911|9-1-1)\b/;

/**
 * Polish round 5 (verification read N-04, W3-19): the patient's paper lines
 * taught as call 911 as a whole (W3-1: the line says 911, or any part of it
 * names a universal 911 sign).
 */
export function paper911Lines(config: WhereToGoConfig | null | undefined, paperWarnings: readonly string[] | undefined): string[] {
  return (paperWarnings ?? []).filter(
    (line): line is string => typeof line === 'string' && line.trim().length > 0 && (PAPER_LINE_SAYS_911.test(line) || textNamesUniversal911(config, line))
  );
}

/**
 * N-04 (W3-19): a table sign whose words are in one of those paper lines is
 * taught as call 911 too, so the table, the module's CALL 911 list and the
 * papers agree ("Dizziness or a fast heartbeat" against the papers' "Confusion,
 * dizziness, fainting, or a rapid heartbeat"). Over-triage is the safe
 * direction (W3-1). A chest sign keeps its own rule (the chest check decides a
 * live report; it is taught as 911 already).
 */
export function signCoveredByPaper911(sign: WhereToGoSign, lines911: readonly string[]): boolean {
  if (sign.call911 === true || sign.call911ByText === true || lines911.length === 0) return false;
  return lines911.some((line) => keysMatchText(sign.keys, line));
}

/** A sign as the block shows it. */
interface TaughtSign {
  text: string;
  /** Shown with "(call 911)" (its row's action is not 911). */
  marked: boolean;
}

/** One group of key signs with its action. */
interface TaughtUnit {
  label?: string;
  signs: TaughtSign[];
  action: string;
}

/** Signs listed for reference, never read out. */
interface OtherGroup {
  /** papers = the patient's own paper lines; table = a keyed fallback row; other = a condition row or a call plan. */
  kind: 'papers' | 'table' | 'other';
  label?: string;
  signs: TaughtSign[];
}

const MAX_PAPER_KEY_SIGNS = 4;

function paperLines(paperWarnings: readonly string[] | undefined): string[] {
  return (paperWarnings ?? [])
    .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    .map((w) => w.trim().replace(/[.\s]+$/, ''));
}

/**
 * P1-17: a keyed fallback row (the module the enrollment picked) whose signs do
 * not match at least half of the patient's own paper warning lines is the wrong
 * list to teach (headache papers enrolled under the infection module): teach
 * the papers, and keep the row's signs for reference, labelled as the table's.
 */
function papersInsteadOfRows(rows: WhereToGoRow[], papers: string[], universalIds: ReadonlySet<string>): boolean {
  if (papers.length === 0 || !rows.every((r) => FALLBACK_ROW_IDS.has(r.conditionId))) return false;
  const signs = rows.flatMap((r) => [...r.er.keySigns, ...r.er.otherSigns]).filter((sign) => !universalIds.has(sign.id));
  const overlapping = papers.filter((line) => signs.some((sign) => keysMatchText(sign.keys, line))).length;
  return overlapping * 2 < papers.length;
}

/**
 * The WHERE TO GO block. Teaches the ER part only: the key signs, the one
 * action, then the catch-all (D3); the other signs are listed for Heather's
 * reference, never read out. Fix round (R1-08, P1-17, D-P1): every ED patient
 * gets one. With table rows it teaches the rows (or, for a keyed fallback row
 * that does not fit their papers, the papers); with no row it teaches the call
 * plan's own row (FEATURE_ED_CALL_PLAN), else their paper warning list, else
 * the one generic action. Null only for a malformed table (never in practice).
 */
export function buildWhereToGoBlock(config: WhereToGoConfig, input: WhereToGoBlockInput): string | null {
  const rows: WhereToGoRow[] = rowsFor(config, input.conditionIds);
  const lang = input.language;
  const es = lang === 'es';
  const sms = input.channel === 'sms';
  const channel: Channel = sms ? 'sms' : 'voice';
  // F-07: a live chest report goes through the chest check on an at-home call that runs it.
  const chestLive = input.chestCheck === true && !sms && input.setting === 'at_home';
  const universalIds = new Set((config.universal911 ?? []).map((u) => u.id));
  const papers = paperLines(input.paperWarnings);
  const plan = rows.length === 0 ? input.planRow : undefined;
  const source: 'rows' | 'papers' | 'plan' | 'none' = rows.length
    ? papersInsteadOfRows(rows, papers, universalIds)
      ? 'papers'
      : 'rows'
    : plan
      ? 'plan'
      : papers.length
        ? 'papers'
        : 'none';

  const lines911 = paper911Lines(config, papers);
  const rowSign = (row: WhereToGoRow, sign: WhereToGoSign): TaughtSign => {
    const text = signText(sign, lang, chestLive);
    // N-04 (W3-19): a table sign inside a paper line taught as 911 is marked (call 911) too.
    if (!row.er.actionIs911 && signCoveredByPaper911(sign, lines911)) {
      return { text: MARK_911_AT_END.test(text) ? text : `${text}${L(lang, MARK_911)}`, marked: true };
    }
    return { text, marked: !row.er.actionIs911 && isMarked911(sign, chestLive) };
  };
  // F-01: a sign from outside the table (a plan or the papers) that names a
  // universal 911 sign anywhere in it is taught as call 911, the whole line.
  const markOutside = (text: string, is911: boolean): TaughtSign => {
    const t = text.replace(/[.\s]+$/, '');
    return { text: is911 && !MARK_911_AT_END.test(t) ? `${t}${L(lang, MARK_911)}` : t, marked: is911 };
  };
  const planSign = (sign: WhereToGoPlanSign): TaughtSign =>
    markOutside(
      L(lang, sign.text),
      !plan!.actionIs911 && (sign.call911 === true || textNamesUniversal911(config, sign.text.en) || textNamesUniversal911(config, sign.text.es))
    );
  const row911Action = rows.some((r) => r.er.actionIs911);
  const paperSign = (line: string): TaughtSign => markOutside(line, !row911Action && textNamesUniversal911(config, line));
  const row911 = rows.find((r) => r.er.actionIs911);
  const defaultAction = L(lang, row911 ? row911.er.action : config.defaultErAction);

  const units: TaughtUnit[] = [];
  const otherGroups: OtherGroup[] = [];
  if (source === 'rows') {
    for (const row of rows) {
      units.push({
        ...(rows.length > 1 ? { label: L(lang, row.label) } : {}),
        signs: row.er.keySigns.map((sign) => rowSign(row, sign)),
        action: L(lang, row.er.action),
      });
    }
    for (const row of rows) {
      const signs = row.er.otherSigns.filter((sign) => !universalIds.has(sign.id)).map((sign) => rowSign(row, sign));
      if (!signs.length) continue;
      // R3 final F-21: a condition row's other signs are the table's (Dele's
      // and Brock's lists), not the patient's papers: "Other warning signs".
      const kind = FALLBACK_ROW_IDS.has(row.conditionId) ? 'table' : 'other';
      const same = otherGroups.find((g) => g.kind === kind && kind === 'other');
      if (same) same.signs.push(...signs.filter((x) => !same.signs.some((y) => y.text === x.text)));
      else otherGroups.push({ kind, label: L(lang, row.label), signs });
    }
  } else if (source === 'papers') {
    units.push({ signs: papers.slice(0, MAX_PAPER_KEY_SIGNS).map(paperSign), action: defaultAction });
    if (papers.length > MAX_PAPER_KEY_SIGNS) otherGroups.push({ kind: 'papers', signs: papers.slice(MAX_PAPER_KEY_SIGNS).map(paperSign) });
    for (const row of rows) {
      const signs = [...row.er.keySigns, ...row.er.otherSigns].filter((sign) => !universalIds.has(sign.id)).map((sign) => rowSign(row, sign));
      if (signs.length) otherGroups.push({ kind: 'table', label: L(lang, row.label), signs });
    }
  } else if (source === 'plan') {
    units.push({ signs: plan!.keySigns.map(planSign), action: L(lang, plan!.action) });
    if (plan!.otherSigns.length) otherGroups.push({ kind: 'other', signs: plan!.otherSigns.map(planSign) });
  }

  const lines: string[] = [];
  lines.push(
    es
      ? '=== A DÓNDE IR (las señales de alarma de este paciente y a dónde lo manda cada una) ==='
      : "=== WHERE TO GO (this patient's warning signs and where each one sends them) ==="
  );
  const fromPapers = source === 'papers';
  if (source === 'none') {
    lines.push(
      sms
        ? es
          ? 'Úsela para responder. Sus señales de alarma no están aquí. Si escribe un síntoma nuevo o que empeora, dé la acción de abajo en su respuesta. Nunca escriba "Ya le dieron de alta".'
          : 'Use it to answer. Their warning signs are not on file here. If they text a new or worse symptom, give the action below in your reply. Never write "You\'re discharged".'
        : es
          ? 'Sus señales de alarma no están aquí. Si le cuenta un síntoma nuevo o que empeora, use la acción de abajo.'
          : 'Their warning signs are not on file here. If they tell you about a new or worse symptom, use the action below.'
    );
    lines.push(
      es
        ? `La única acción para un síntoma nuevo o que empeora: "${defaultAction}"`
        : `The one action for a new or worse symptom: "${defaultAction}"`
    );
  } else {
    if (sms) {
      lines.push(
        es
          ? `Úsela para responder. Si escribe una de estas señales, nombre la señal y el lugar en su respuesta, por ejemplo: "El dolor de barriga constante es una de las señales de alarma de su lista. Por favor regrese a la sala de emergencias ahora. Si se vuelve grave, llame al 911." Para el dolor de pecho: "Por favor llame al 911 ahora." Nunca escriba "Ya le dieron de alta". Sus señales principales${fromPapers ? ', de sus propios papeles de alta' : ''}:`
          : `Use it to answer. If they text one of these signs, name the sign and the place in your reply, for example: "Constant belly pain is one of the warning signs on your list. Please go back to the emergency department now. If it becomes severe, call 911." For chest pain: "Please call 911 now." Never write "You're discharged". Their main warning signs${fromPapers ? ', from their own discharge papers' : ''}:`
      );
    } else {
      lines.push(
        es
          ? `Enseñe solo la parte de emergencia, una vez, con palabras sencillas, una señal por frase corta. Las principales${fromPapers ? ', de sus propios papeles de alta' : ''}:`
          : `Teach only the emergency part, once, in plain words, one sign per short sentence. The main ones${fromPapers ? ', from their own discharge papers' : ''}:`
      );
    }
    const actions = new Set(units.map((u) => u.action));
    for (const unit of units) {
      if (unit.label && units.length > 1) lines.push(es ? `Para su ${unit.label}:` : `For their ${unit.label}:`);
      for (const sign of unit.signs) lines.push(`  - ${sign.text}`);
      if (actions.size > 1) lines.push(es ? `  Acción: "${unit.action}"` : `  Action: "${unit.action}"`);
    }
    if (actions.size === 1) {
      lines.push(es ? `La única acción para todas: "${[...actions][0]}"` : `The one action for all of them: "${[...actions][0]}"`);
    }
    if (units.some((u) => u.signs.some((sign) => sign.marked))) {
      lines.push(
        es
          ? 'Una señal marcada (llame al 911) significa llamar al 911 ahora, sin manejar, aunque la acción de arriba diga otra cosa.'
          : 'A sign marked (call 911) means call 911 now, and do not drive, whatever the action above says.'
      );
    }
  }
  if (!sms) {
    lines.push(es ? `Después diga una vez: "${L(lang, config.catchAll)}"` : `Then say once: "${L(lang, config.catchAll)}"`);
  }

  for (const group of otherGroups) {
    const marked = group.signs.some((sign) => sign.marked);
    const how = marked
      ? es
        ? 'una marcada (llame al 911) significa llamar al 911 ahora; cualquier otra, la acción de arriba'
        : 'one marked (call 911) means call 911 now; any other one, the action above'
      : es
        ? 'con la misma acción'
        : 'with the same action';
    const list = sentenceList(group.signs.map((sign) => sign.text), lang);
    const use = es
      ? `no las lea en voz alta; úselas cuando pregunte por un síntoma, ${how}`
      : `do not read these out; use them when the patient asks about a symptom, ${how}`;
    if (group.kind === 'papers') {
      lines.push(
        es
          ? `Otras razones de sus papeles para regresar a la sala de emergencias (${use}): ${list}.`
          : `Other reasons on their papers to go back to the emergency department (${use}): ${list}.`
      );
    } else if (group.kind === 'table') {
      lines.push(
        es
          ? `Señales de alarma de ${group.label ?? 'su diagnóstico'} de la tabla, no de sus papeles (${use}): ${list}.`
          : `Warning signs for ${group.label ?? 'their diagnosis'} from the table, not from their papers (${use}): ${list}.`
      );
    } else {
      lines.push(es ? `Otras señales de alarma (${use}): ${list}.` : `Other warning signs (${use}): ${list}.`);
    }
  }

  // The universal 911 signs are listed once, on their own line (fix round R1-03, R3 P0-1).
  const shown = new Set(
    source === 'rows' || source === 'papers'
      ? rows.flatMap((r) => [...r.er.keySigns, ...r.er.otherSigns]).flatMap((sign) => sign.covers ?? [])
      : []
  );
  const universal = (config.universal911 ?? []).filter((u) => !shown.has(u.id)).map((u) => L(lang, u.text).replace(MARK_911_AT_END, ''));
  if (universal.length) {
    lines.push(
      es
        ? `Llamar al 911 ahora, sin manejar, para cualquiera de estas, tenga lo que tenga (no las lea en voz alta; úselas cuando le cuente un síntoma): ${sentenceList(universal, lang)}.`
        : `Call 911 now, and do not drive, for any of these, whatever their condition (do not read these out; use them when the patient tells you about a symptom): ${sentenceList(universal, lang)}.`
    );
  }

  // P2-3: one sentence per office entry, in the third person. At home the place
  // follows the clock; in the ED (teaching for later) it follows the entry.
  const allOffice = uniqueById(rows.flatMap((r) => r.edFollowUpOffice));
  // N-03: with a questions number on their papers, the question entries name it, wherever they are.
  const papersQuestion = (e: (typeof allOffice)[number]) => input.papersQuestionsNumber === true && isQuestionOfficeEntry(e);
  const questionEntries = allOffice.filter(papersQuestion);
  const office = allOffice.filter((e) => !papersQuestion(e));
  const entry = (e: (typeof allOffice)[number]) => midSentenceKeepCase(L(lang, e.text));
  const questionLine = (e: (typeof allOffice)[number]) => `  - ${entry(e)}: ${L(lang, PAPERS_QUESTIONS_PLACE)}.`;
  // Re-read after polish round 5: where each entry carries its own place (in the
  // ED, or with the office closed), the question entries join the same list.
  let questionsShown = false;
  if (office.length) {
    const closedPlace = (e: (typeof office)[number], when: 'today' | 'later') =>
      e.whenClosed === 'go_to_er'
        ? es
          ? 'la sala de emergencias'
          : 'the emergency department'
        : when === 'today'
          ? es
            ? 'hoy el consultorio de su médico de cabecera, y la sala de emergencias si empeora'
            : "their regular doctor's office today, and the emergency department if it gets worse"
          : es
            ? 'el consultorio de su médico de cabecera, y la sala de emergencias si empeora'
            : "their regular doctor's office, and the emergency department if it gets worse";
    if (input.setting === 'in_ed') {
      lines.push(
        es
          ? 'Para cuando esté en casa, a dónde va cada una de estas (una frase, solo si viene al caso):'
          : 'For once they are home, where each of these goes (one sentence, only if it comes up):'
      );
      for (const e of office) {
        lines.push(
          input.officeHoursSet
            ? es
              ? `  - ${entry(e)}: la oficina de seguimiento de la sala de emergencias en su horario (el número está en NÚMEROS DE TELÉFONO); fuera de ese horario, ${closedPlace(e, 'later')}.`
              : `  - ${entry(e)}: the emergency department follow-up office during its hours (the number is in PHONE NUMBERS); outside its hours, ${closedPlace(e, 'later')}.`
            : `  - ${entry(e)}: ${closedPlace(e, 'later')}.`
        );
      }
      for (const e of questionEntries) lines.push(questionLine(e));
      questionsShown = true;
    } else if (input.officeOpenNow) {
      lines.push(
        es
          ? 'La oficina de seguimiento de la sala de emergencias se encarga de cada una de estas hoy (una frase, solo si viene al caso; el número está en NÚMEROS DE TELÉFONO):'
          : 'The emergency department follow-up office handles each of these today (one sentence, only if it comes up; the number is in PHONE NUMBERS):'
      );
      for (const e of office) lines.push(`  - ${entry(e)}.`);
    } else {
      lines.push(
        es
          ? 'La oficina de seguimiento de la sala de emergencias está cerrada ahora o no tiene horario, así que no la ofrezca. En su lugar, para cada una:'
          : 'The emergency department follow-up office is closed now or has no hours set, so do not offer it. Instead, for each one:'
      );
      for (const e of office) lines.push(`  - ${entry(e)}: ${closedPlace(e, 'today')}.`);
      for (const e of questionEntries) lines.push(questionLine(e));
      questionsShown = true;
    }
  }
  if (questionEntries.length && !questionsShown) {
    lines.push(
      input.setting === 'in_ed'
        ? es
          ? 'Para cuando esté en casa, a dónde va cada pregunta (una frase, solo si viene al caso):'
          : 'For once they are home, where each question goes (one sentence, only if it comes up):'
        : es
          ? 'A dónde va cada pregunta (una frase, solo si viene al caso):'
          : 'Where each question goes (one sentence, only if it comes up):'
    );
    for (const e of questionEntries) lines.push(questionLine(e));
  }
  // R3 final F-08: the papers' own follow-up timeframe, or none.
  const when = input.followUpWhen?.trim();
  lines.push(
    when
      ? es
        ? `Su médico de cabecera (una frase): el seguimiento que indican sus papeles (${when}), y que lleve sus papeles de alta; las preguntas sobre sus medicinas de siempre son para su médico de cabecera.`
        : `Their regular doctor (one sentence): the follow-up their papers give (${when}), and bring the discharge papers; questions about their usual home medicines go to their primary care doctor.`
      : es
        ? 'Su médico de cabecera (una frase): que vea a su médico de cabecera y lleve sus papeles de alta; las preguntas sobre sus medicinas de siempre también son para su médico de cabecera.'
        : 'Their regular doctor (one sentence): see their primary care doctor and bring the discharge papers; questions about their usual home medicines go there too.'
  );
  const expected = uniqueById(rows.flatMap((r) => r.expected)).map((e) => L(lang, e.text));
  if (expected.length && source === 'rows' && !input.omitExpected) {
    lines.push(
      es
        ? `Esperado durante la recuperación (no es motivo para regresar): ${sentenceList(expected, lang)}.`
        : `Expected while they recover (not a reason to go back): ${sentenceList(expected, lang)}.`
    );
  }
  // P2-2: no "middle step" claim (the ED follow-up office is one); no urgent care.
  lines.push(
    es
      ? 'Cada señal de arriba lleva a su acción: el 911 para las marcadas (llame al 911) y para la lista del 911, la acción de arriba para las demás. Mándelo solo a los lugares que nombra esta tabla, nunca a un centro de atención de urgencia.'
      : 'Every sign above means its action: 911 for the ones marked (call 911) and for the 911 list, the action above for the rest. Send them only to the places this table names, never to an urgent care.'
  );
  if (input.setting === 'in_ed') {
    lines.push(
      es
        ? 'Sigue en la sala de emergencias: enséñelas para cuando esté en casa (entonces una señal marcada (llame al 911), de la lista del 911 o de la lista de DOLOR DE PECHO, es decir dolor de pecho junto con una señal de peligro, significa llamar al 911, sin manejar). Si tiene una AHORA, del nivel que sea, dígale que se lo diga a su enfermera o a su médico ahora; esa regla gana. Solo algo que no está pasando ahora puede esperar hasta antes de irse.'
        : 'They are still in the emergency department: teach these for once they are home (then a sign marked (call 911), in the 911 list or in the CHEST PAIN list, that is chest pain together with a danger sign, means call 911, do not drive). If they have one RIGHT NOW, at any level, tell them to tell their nurse or doctor now; that rule wins. Only a concern that is not happening now can wait until before they leave.'
    );
  } else if (input.pointToRedFlagLists) {
    // Polish round 5 (verification read N-09): a knowledge-bank RED says 911 too, so it is an exception here.
    lines.push(
      es
        ? 'Además: las listas de SEÑALES DE ALARMA de abajo deciden el nivel de la escalación para una señal que tiene ahora; esta tabla decide a dónde lo manda, excepto que cualquier señal de SEÑALES DE ALARMA: LLAMAR AL 911 AHORA, de los CRITERIOS DE 9-1-1 INMEDIATO o de la lista de DOLOR DE PECHO (dolor de pecho junto con una señal de peligro), o un RED de assess_ed_symptom, siempre significa llamar al 911 ahora, sin manejar.'
        : 'Also: the RED FLAGS lists below decide the escalation level for a sign they have now; this table decides where you send them, except that any sign in RED FLAGS: CALL 911 NOW, the IMMEDIATE 9-1-1 CRITERIA or the CHEST PAIN list (chest pain together with a danger sign), or an assess_ed_symptom RED, always means call 911 now, do not drive.'
    );
  } else if (sms) {
    lines.push(
      es
        ? 'Además: una señal de SEÑALES DE EMERGENCIA POR MENSAJE, o un RED de assess_ed_symptom, siempre significa llamar al 911 ahora, aunque esta tabla la ponga en otro lugar.'
        : 'Also: a sign in EMERGENCY SIGNS BY TEXT, or an assess_ed_symptom RED, always means call 911 now, even where this table lists it with another action.'
    );
  } else {
    lines.push(
      es
        ? 'Además: cualquier señal de los CRITERIOS DE 9-1-1 INMEDIATO o de la lista de DOLOR DE PECHO (dolor de pecho junto con una señal de peligro), o un RED de assess_ed_symptom, siempre significa llamar al 911 ahora, sin manejar.'
        : 'Also: any sign in the IMMEDIATE 9-1-1 CRITERIA or the CHEST PAIN list (chest pain together with a danger sign), or an assess_ed_symptom RED, always means call 911 now, do not drive.'
    );
  }
  return say911(lines.join('\n'), lang, channel);
}

// ---------------------------------------------------------------------------
// Coverage of other lists by the block (R3 duplicate passage 5)
// ---------------------------------------------------------------------------

/** Which of another list's signs the WHERE TO GO block already teaches. */
export interface WhereToGoCoverage {
  /** Every part of this text is a sign the block teaches as call 911. */
  call911(text: string): boolean;
  /** Every part of this text is a sign the block teaches (any action). */
  any(text: string): boolean;
}

/**
 * The block's coverage for the rows it teaches: their key and other signs and
 * the universal 911 list. A text is covered only when EVERY part of it (split
 * on commas, semicolons and "or") is a taught sign's words, so a list item with
 * any part the block does not teach is never treated as covered. Null when the
 * block teaches no table row (papers, a call plan or the generic action).
 */
export function whereToGoCoverage(config: WhereToGoConfig, conditionIds: readonly string[]): WhereToGoCoverage | null {
  const rows = rowsFor(config, conditionIds);
  if (rows.length === 0) return null;
  const signs = [
    ...rows.flatMap((r) => [...r.er.keySigns, ...r.er.otherSigns].map((sign) => ({ keys: sign.keys, is911: r.er.actionIs911 || sign.call911 === true }))),
    ...(config.universal911 ?? []).map((u) => ({ keys: u.keys, is911: true })),
  ];
  const covered = (text: string, need911: boolean) => {
    const ps = signParts(text);
    return ps.length > 0 && ps.every((p) => signs.some((s) => (!need911 || s.is911) && keysMatchText(s.keys, p)));
  };
  return { call911: (text) => covered(text, true), any: (text) => covered(text, false) };
}

// ---------------------------------------------------------------------------
// The numbers block (6.2.2) and the post-contact audit (6.2.6)
// ---------------------------------------------------------------------------

export const NUMBERS_RULE = {
  en: "Say a phone number only from this list, exactly as written, in its printed groups, slowly. If they ask for a number that is not on this list, say you don't have it and where it can be found.",
  es: 'Diga un número de teléfono solo de esta lista, exactamente como está escrito, en sus grupos impresos, despacio. Si le piden un número que no está en esta lista, diga que no lo tiene y dónde se puede encontrar.',
} as const;

/** P2-16: by text a number is written, not spoken in groups. */
export const NUMBERS_RULE_SMS = {
  en: "Write a phone number only from this list, exactly as written. If they ask for a number that is not on this list, say you don't have it and where it can be found.",
  es: 'Escriba un número de teléfono solo de esta lista, exactamente como está escrito. Si le piden un número que no está en esta lista, diga que no lo tiene y dónde se puede encontrar.',
} as const;

/** Digits only, without a leading US country code. */
export function phoneDigits(phone: string): string {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/** A settings number stored as bare digits, grouped the way it is said (212-555-0100). */
export function formatSettingPhone(phone: string): string {
  const raw = (phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (/[\s().-]/.test(raw)) return raw;
  if (digits.length === 10) return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits.startsWith('1')) return `1-${digits.slice(1, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
  return raw;
}

const LABELS = {
  nineOneOne: { en: 'Emergencies', es: 'Emergencias' },
  poison: { en: 'Poison Control', es: 'Control de Envenenamientos (Poison Control)' },
  office: { en: 'The emergency department follow-up office', es: 'La oficina de seguimiento de la sala de emergencias' },
  appointment: { en: 'Their follow-up appointment', es: 'Su cita de seguimiento' },
  afterHours: { en: 'Questions outside Heather\'s hours', es: 'Preguntas fuera del horario de Heather' },
} as const;

const POISON_DIGITS = phoneDigits(FIXED_NUMBERS.poisonControl);

/**
 * Every number Heather may say on this contact, in order, deduplicated by
 * digits. 911 and Poison Control are always present and never replaced: an
 * entry that repeats either is dropped, and so is any other number labelled
 * as Poison Control. Entries with fewer than 7 digits are dropped.
 */
export function buildNumbersEntries(input: NumbersBlockInput): NumbersBlockEntry[] {
  const lang = input.language;
  const seen = new Set<string>([FIXED_NUMBERS.nineOneOne, POISON_DIGITS]);
  const out: NumbersBlockEntry[] = [];
  const add = (key: NumbersBlockEntry['key'], label: string, phone: string | null | undefined, source: NumbersBlockEntry['source']) => {
    const shown = (phone ?? '').trim();
    const digits = phoneDigits(shown);
    if (digits.length < 7 || seen.has(digits)) return;
    if (/poison|envenenam/i.test(label)) return;
    seen.add(digits);
    out.push({ key, label: label.trim() || key, phone: shown, source });
  };
  for (const p of input.paperHelp ?? []) add('paper_help', p.label, p.phone, 'paper');
  for (const p of input.paperFollowUps ?? []) add('paper_followup', p.label, p.phone, 'paper');
  if (input.edFollowUpOfficePhone) add('ed_follow_up_office', L(lang, LABELS.office), formatSettingPhone(input.edFollowUpOfficePhone), 'setting');
  if (input.followUpAppointmentPhone) add('followup_appointment', L(lang, LABELS.appointment), input.followUpAppointmentPhone, 'appointment');
  if (input.afterHoursReplyNumber) add('after_hours_reply', L(lang, LABELS.afterHours), formatSettingPhone(input.afterHoursReplyNumber), 'setting');
  out.push({ key: 'poison_control', label: L(lang, LABELS.poison), phone: FIXED_NUMBERS.poisonControl, source: 'fixed' });
  out.push({ key: 'nine_one_one', label: L(lang, LABELS.nineOneOne), phone: FIXED_NUMBERS.nineOneOne, source: 'fixed' });
  return out;
}

/** The numbers block: every number Heather may say on this contact, then the rule. */
export function buildNumbersBlock(input: NumbersBlockInput): string {
  const lang = input.language;
  const entries = buildNumbersEntries(input);
  const header = lang === 'es' ? '=== NÚMEROS DE TELÉFONO QUE PUEDE DECIR ===' : '=== PHONE NUMBERS YOU MAY SAY ===';
  // On the phone 911 is said digit by digit, as every ED phone prompt already asks.
  const spoken911 = input.channel === 'voice' ? (lang === 'es' ? ' (diga "nueve-uno-uno")' : ' (say "nine-one-one")') : '';
  return [
    header,
    ...entries.map((e) => `- ${e.label}: ${e.phone}${e.key === 'nine_one_one' ? spoken911 : ''}`),
    L(lang, input.channel === 'sms' ? NUMBERS_RULE_SMS : NUMBERS_RULE),
  ].join('\n');
}

const NUMBER_WORDS: Record<string, string> = {
  zero: '0',
  oh: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  cero: '0',
  uno: '1',
  dos: '2',
  tres: '3',
  cuatro: '4',
  cinco: '5',
  seis: '6',
  siete: '7',
  ocho: '8',
  nueve: '9',
};

/** Spoken digits become digits: "one eight hundred, two two two" -> "1 800, 222". */
function digitize(text: string): string {
  let t = (text ?? '').toLowerCase();
  t = t.replace(
    /\b(zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/g,
    (w) => NUMBER_WORDS[w]
  );
  t = t.replace(/\bdouble[\s-]+(\d)\b/g, (_m, d: string) => `${d}${d}`);
  t = t.replace(/(\d)[\s-]+(?:hundred|cien(?:tos)?)\b/g, (_m, d: string) => `${d}00`);
  t = t.replace(/(\d)[\s-]+(?:thousand|mil)\b/g, (_m, d: string) => `${d}000`);
  // Digits said one at a time ("2 1 2", "9-1-1") become one group.
  t = t.replace(/\b\d(?:[ -]\d\b)+/g, (run) => run.replace(/[ -]/g, ''));
  return t;
}

/** Phone-shaped runs: (1-)NNN-NNN-NNNN in any grouping, NNN-NNNN, or 7 to 15 bare digits. */
const PHONE_PATTERNS: RegExp[] = [
  /(?:\+?\b1[\s.,-]*)?\(?\b\d{3}\)?[\s.,-]*\d{3}[\s.,-]*\d{4}\b/g,
  /\b\d{3}[\s.-]\d{4}\b/g,
  /\b\d{7,15}\b/g,
];

/**
 * Phone numbers in Heather's words that are not in the numbers block (6.2.6).
 * Written or spoken, in groups. A number matches when it equals an allowed one
 * or is its last 7+ digits. Doses, dates and day counts are not phone-shaped.
 * Never logs anything.
 */
export function findUnlistedNumbers(
  text: string,
  allowed: ReadonlyArray<Pick<NumbersBlockEntry, 'phone'>>,
  turnRef: string
): UnlistedNumberFinding[] {
  const allowedDigits = allowed.map((e) => phoneDigits(e.phone)).filter((d) => d.length >= 7);
  const out: UnlistedNumberFinding[] = [];
  const seen = new Set<string>();
  let rest = digitize(text);
  for (const pattern of PHONE_PATTERNS) {
    rest = rest.replace(pattern, (run) => {
      const digits = phoneDigits(run);
      if (digits.length >= 7 && digits.length <= 15 && !seen.has(digits)) {
        seen.add(digits);
        const listed = allowedDigits.some((a) => a === digits || a.endsWith(digits) || digits.endsWith(a));
        if (!listed) out.push({ turnRef, digits });
      }
      return ' ';
    });
  }
  return out;
}

/** What stands in for a number that is not in the block (R1-11). */
export const UNLISTED_NUMBER_REDACTION = {
  en: 'the number on your discharge papers',
  es: 'el número de sus papeles de alta',
} as const;

/**
 * R1-11: the reply with only its unlisted numbers replaced (the rest, such as
 * "go back to the emergency department now", is kept). Written numbers in any
 * grouping are replaced; `residual` is true when a number is still there after
 * that (spelled out in words), and the caller then sends the fixed safe text.
 * Allowed numbers (911, Poison Control, the block) are never touched.
 */
export function redactUnlistedNumbers(
  text: string,
  allowed: ReadonlyArray<Pick<NumbersBlockEntry, 'phone'>>,
  language: Lang
): { text: string; redacted: number; residual: boolean } {
  const allowedDigits = allowed.map((e) => phoneDigits(e.phone)).filter((d) => d.length >= 7);
  const replacement = L(language, UNLISTED_NUMBER_REDACTION);
  let redacted = 0;
  let out = text ?? '';
  for (const pattern of PHONE_PATTERNS) {
    out = out.replace(pattern, (run) => {
      const digits = phoneDigits(run);
      if (digits.length < 7 || digits.length > 15) return run;
      if (allowedDigits.some((a) => a === digits || a.endsWith(digits) || digits.endsWith(a))) return run;
      redacted += 1;
      return replacement;
    });
  }
  return { text: out, redacted, residual: findUnlistedNumbers(out, allowed, 'redaction-check').length > 0 };
}

/** What a text says instead when Heather's reply carried a number not in the block. */
export const UNLISTED_NUMBER_SAFE_TEXT = {
  en: "I'm sorry, I can't confirm that number by text. Please use the number printed on your discharge papers. If something serious is happening, call 911. For a possible poisoning or overdose, call Poison Control at 1-800-222-1222.",
  es: 'Lo siento, no puedo confirmar ese número por mensaje. Por favor use el número impreso en sus papeles de alta. Si está pasando algo grave, llame al 911. Para una posible intoxicación o sobredosis, llame a Poison Control al 1-800-222-1222.',
} as const;
