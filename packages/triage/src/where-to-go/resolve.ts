/**
 * Where to go (WS-B): the resolver. Plan 6.2.2.
 *
 * Order, most urgent first:
 *  1. every 911 sign (fix round R1-03, R3 P0-1): a sign marked 911 in any of
 *     the patient's rows, every sign of a chest-pain row, a chest sign by text
 *     (`call911ByText`), then the config's `universal911` list, which needs no
 *     row at all. Nothing below can answer words a 911 sign answers;
 *  2. a sign in the ER column of any of the patient's rows (go back to the ED),
 *     or a line on the patient's own paper warning list (the row's ER action;
 *     911 when the line itself says 911). A keyed fallback row's sign marked
 *     `deferToSpecific` steps aside when one of the patient's own condition
 *     rows answers the same words (R1-15), and the result says so;
 *  3. the ED follow-up office column (inside its hours; outside them, or with
 *     no hours set, the entry's own `whenClosed`), skipping an entry whose
 *     `excludes` are in the words;
 *  4. the regular doctor column;
 *  5. the expected list (an entry with `requiresMedicine` only when that
 *     medicine is in the words or the patient's medicines);
 *  6. nothing matched: today's tier (`source: 'default'`).
 * Then the floor: a result less urgent than `todayTier` is replaced by that
 * tier's own line (`source: 'default'`). In the ED the destination is kept for
 * the record but the line is always "tell your nurse or doctor" (invariant 8).
 *
 * Pure: the clock is an input, the table is loaded once (or passed in).
 */
import { FALLBACK_ROW_IDS, loadWhereToGoConfig, rowsFor } from './config';
import { anyKeyMatches, foldSymptom, keysMatchText, namesSymptomWords, paperLineMatches, stemWord, type FoldedSymptom } from './match';
import { lineForResult, paper911Lines, signCoveredByPaper911, textNamesUniversal911 } from './lines';
import {
  DESTINATION_URGENCY,
  type OfficeHours,
  type ResolveWhereToGoInput,
  type WhereToGoColumn,
  type WhereToGoConditionId,
  type WhereToGoConfig,
  type WhereToGoConversation,
  type WhereToGoDestination,
  type WhereToGoPlanRow,
  type WhereToGoNumberKey,
  type WhereToGoResult,
  type WhereToGoRow,
  type WhereToGoSign,
  type WhereToGoSource,
} from './types';

// ---------------------------------------------------------------------------
// Office hours
// ---------------------------------------------------------------------------

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function minutesOf(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59) return null;
  return h * 60 + min;
}

function localDayAndMinute(now: Date, timeZone: string): { day: number; minute: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const day = WEEKDAYS[get('weekday')];
    const hour = Number(get('hour'));
    const minute = Number(get('minute'));
    if (day === undefined || !Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return { day, minute: (hour % 24) * 60 + minute };
  } catch {
    return null;
  }
}

/**
 * Is the ED follow-up office open at `now`? Null, empty or unreadable hours mean
 * closed (O2). A window whose close is at or before its open runs past midnight.
 */
export function isOfficeOpen(hours: OfficeHours | null | undefined, now: Date): boolean {
  if (!hours || !Array.isArray(hours.weekly) || hours.weekly.length === 0 || !hours.timeZone) return false;
  const local = localDayAndMinute(now, hours.timeZone);
  if (!local) return false;
  for (const w of hours.weekly) {
    const open = minutesOf(String(w.open ?? ''));
    const close = minutesOf(String(w.close ?? ''));
    if (open === null || close === null || typeof w.day !== 'number') continue;
    if (close > open) {
      if (w.day === local.day && local.minute >= open && local.minute < close) return true;
    } else {
      // Past midnight: [open, 24:00) on `day`, [00:00, close) on the next day.
      if (w.day === local.day && local.minute >= open) return true;
      if ((w.day + 1) % 7 === local.day && local.minute < close) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// The floor ("never less urgent than today")
// ---------------------------------------------------------------------------

export type TodayTier = NonNullable<ResolveWhereToGoInput['todayTier']>;

/**
 * Today's YELLOW line is "call your doctor's office about it today, 911 if it
 * gets worse": a same-day contact. So a YELLOW is met by the ED office or
 * anything more urgent, or by a same-day regular-doctor line (a closed office's
 * `whenClosed`, or the default line itself). A routine regular-doctor entry or
 * `expected` is not. RED is met only by 911.
 */
export function meetsTodayTier(result: Pick<WhereToGoResult, 'destination' | 'source' | 'matched'>, todayTier: TodayTier | undefined): boolean {
  if (!todayTier || todayTier === 'green' || todayTier === 'unclear') return true;
  if (todayTier === 'red') return result.destination === 'call_911';
  if (DESTINATION_URGENCY[result.destination] >= DESTINATION_URGENCY.call_ed_follow_up_office) return true;
  if (result.destination === 'call_regular_doctor') {
    return result.source === 'default' || result.matched?.column === 'ed_follow_up_office';
  }
  return false;
}

function defaultDestination(todayTier: TodayTier | undefined, symptomDefault: boolean, officeOpen: boolean): WhereToGoDestination {
  if (todayTier === 'red') return 'call_911';
  if (todayTier === 'green') return 'expected';
  // R1-07: an unmatched YELLOW symptom goes to Brock's middle column while it is
  // open, else back to the emergency department (one place, never less urgent).
  if (todayTier === 'yellow' && symptomDefault) return officeOpen ? 'call_ed_follow_up_office' : 'go_to_er';
  return 'call_regular_doctor';
}

function numberKeyFor(destination: WhereToGoDestination): WhereToGoNumberKey {
  switch (destination) {
    case 'call_911':
      return 'nine_one_one';
    case 'call_ed_follow_up_office':
      return 'ed_follow_up_office';
    case 'call_regular_doctor':
      return 'regular_doctor';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------

/** Words that keep a symptom out of the expected list (stems, see match.ts). */
const EXPECTED_BLOCKERS: ReadonlySet<string> = new Set(
  ['severe', 'extreme', 'extremely', 'very', 'worse', 'worsening', 'terrible', 'awful', 'unbearable', 'cant', 'cannot', 'unable', 'high', 'blood', 'peor', 'grave', 'fuerte'].map(
    stemWord
  )
);

interface Candidate {
  destination: WhereToGoDestination;
  source: WhereToGoSource;
  column: WhereToGoColumn;
  conditionId?: WhereToGoConditionId;
  entryId?: string;
  /** Regular-doctor entries may carry their own line. */
  say?: { en: string; es: string };
  toConfirm?: boolean;
  deferredFrom?: string;
}

type Folded = FoldedSymptom;

/**
 * Is this row sign a 911 sign here? A chest sign (`call911ByText`) is 911 by
 * text and on a call with no chest check (R3 final F-07, D3); where the chest
 * check runs it decides a live report, so the sign keeps the row's action.
 */
function signIs911(row: WhereToGoRow, sign: WhereToGoSign, sms: boolean, chestCheck = false, lines911: readonly string[] = []): boolean {
  return (
    row.er.actionIs911 ||
    sign.call911 === true ||
    (sign.call911ByText === true && (sms || !chestCheck)) ||
    // Polish round 5 (N-04, W3-19): inside a paper line taught as 911, as the block teaches it.
    signCoveredByPaper911(sign, lines911)
  );
}

const ER_COLUMNS = (row: WhereToGoRow): Array<['er_key' | 'er_other', WhereToGoSign[]]> => [
  ['er_key', row.er.keySigns],
  ['er_other', row.er.otherSigns],
];

/**
 * Step 1: every 911 sign. The patient's rows first (so the match names their
 * own sign), then the universal list, which applies with no row at all.
 */
function call911Candidate(
  config: WhereToGoConfig,
  rows: WhereToGoRow[],
  symptom: Folded,
  sms: boolean,
  chestCheck: boolean,
  lines911: readonly string[] = []
): Candidate | null {
  for (const row of rows) {
    for (const [column, signs] of ER_COLUMNS(row)) {
      for (const sign of signs) {
        if (!signIs911(row, sign, sms, chestCheck, lines911) || !anyKeyMatches(sign.keys, symptom)) continue;
        return {
          destination: 'call_911',
          source: 'table',
          column,
          conditionId: row.conditionId,
          entryId: sign.id,
          ...(sign.toConfirm ? { toConfirm: true } : {}),
        };
      }
    }
  }
  for (const sign of config.universal911 ?? []) {
    if (!anyKeyMatches(sign.keys, symptom)) continue;
    return {
      destination: 'call_911',
      source: 'table',
      column: 'universal_911',
      ...(rows[0] ? { conditionId: rows[0].conditionId } : {}),
      entryId: sign.id,
      ...(sign.toConfirm ? { toConfirm: true } : {}),
    };
  }
  return null;
}

/** A call plan sign answers these words the way a paper line does (its English and Spanish text). */
function planSignMatches(sign: WhereToGoPlanRow['keySigns'][number], symptom: Folded): boolean {
  return paperLineMatches(sign.text.en, symptom) || (sign.text.es !== sign.text.en && paperLineMatches(sign.text.es, symptom));
}

/**
 * D-P1: the call plan's own row, for a patient with no table row. Its 911 signs
 * (or every sign, when its action is 911) first; then the rest, back to the ED.
 */
function planCandidate(config: WhereToGoConfig | null, plan: WhereToGoPlanRow, symptom: Folded, want911: boolean): Candidate | null {
  for (const sign of [...plan.keySigns, ...plan.otherSigns]) {
    // F-01: a plan sign naming a universal 911 sign anywhere is a 911 sign.
    const is911 =
      plan.actionIs911 || sign.call911 === true || textNamesUniversal911(config, sign.text.en) || textNamesUniversal911(config, sign.text.es);
    if (is911 !== want911 || !planSignMatches(sign, symptom)) continue;
    return { destination: is911 ? 'call_911' : 'go_to_er', source: 'table', column: 'call_plan', entryId: sign.id };
  }
  return null;
}

/** Step 2: the ER (go back to the ED) signs. Deferred fallback signs are returned apart. */
function erCandidate(
  rows: WhereToGoRow[],
  symptom: Folded,
  sms: boolean,
  chestCheck: boolean,
  lines911: readonly string[] = []
): { found: Candidate | null; deferred: Candidate | null } {
  const hasOwnRow = rows.some((r) => !FALLBACK_ROW_IDS.has(r.conditionId));
  let deferred: Candidate | null = null;
  for (const row of rows) {
    for (const [column, signs] of ER_COLUMNS(row)) {
      for (const sign of signs) {
        if (signIs911(row, sign, sms, chestCheck, lines911) || !anyKeyMatches(sign.keys, symptom)) continue;
        const candidate: Candidate = {
          destination: 'go_to_er',
          source: 'table',
          column,
          conditionId: row.conditionId,
          entryId: sign.id,
          ...(sign.toConfirm ? { toConfirm: true } : {}),
        };
        if (sign.deferToSpecific && hasOwnRow) {
          deferred ??= candidate;
          continue;
        }
        return { found: candidate, deferred };
      }
    }
  }
  return { found: null, deferred };
}

const SAYS_911 = /\b(?:911|9-1-1)\b/;

function paperCandidate(
  config: WhereToGoConfig | null,
  rows: WhereToGoRow[],
  paperWarnings: readonly string[],
  symptom: Folded
): Candidate | null {
  const index = paperWarnings.findIndex((line) => typeof line === 'string' && paperLineMatches(line, symptom));
  if (index === -1) return null;
  // The row's action, or 911 when the patient's own line says to call 911 or
  // names a universal 911 sign anywhere in it (F-01: the block teaches it so).
  const is911 =
    rows.some((r) => r.er.actionIs911) || SAYS_911.test(paperWarnings[index]) || textNamesUniversal911(config, paperWarnings[index]);
  return {
    destination: is911 ? 'call_911' : 'go_to_er',
    source: 'paper',
    column: 'paper_warning',
    ...(rows[0] ? { conditionId: rows[0].conditionId } : {}),
    entryId: `paper:${index}`,
  };
}

/** Is this entry ruled out by its `excludes`, or missing the medicine it requires? */
function entryApplies(
  entry: { keys: string[]; excludes?: string[]; requiresMedicine?: string[]; logistics?: boolean },
  symptom: Folded,
  medicines: readonly string[]
): boolean {
  if (!anyKeyMatches(entry.keys, symptom)) return false;
  // R1 final WTG-02: a logistics entry steps aside for words that also name a symptom.
  if (entry.logistics && namesSymptomWords(symptom)) return false;
  if (entry.excludes && anyKeyMatches(entry.excludes, symptom)) return false;
  if (entry.requiresMedicine) {
    const named =
      anyKeyMatches(entry.requiresMedicine, symptom) || medicines.some((m) => typeof m === 'string' && keysMatchText(entry.requiresMedicine!, m));
    if (!named) return false;
  }
  return true;
}

/** R3 final F-08: the primary care line with the papers' own timeframe (never a made-up one). */
function primaryCareSay(when: string | undefined, say: { en: string; es: string } | undefined) {
  if (!when) return say;
  return {
    en: `Please see your doctor for the follow-up your papers give (${when}), and bring your discharge papers.`,
    es: `Por favor vea a su médico para el seguimiento que indican sus papeles (${when}), y lleve sus papeles de alta.`,
  };
}

function tableCandidate(
  rows: WhereToGoRow[],
  symptom: Folded,
  officeOpen: boolean,
  medicines: readonly string[],
  followUpWhen?: string
): Candidate | null {
  for (const row of rows) {
    for (const entry of row.edFollowUpOffice) {
      if (!entryApplies(entry, symptom, medicines)) continue;
      return {
        destination: officeOpen ? 'call_ed_follow_up_office' : entry.whenClosed,
        source: 'table',
        column: 'ed_follow_up_office',
        conditionId: row.conditionId,
        entryId: entry.id,
        ...(entry.toConfirm ? { toConfirm: true } : {}),
      };
    }
  }
  for (const row of rows) {
    for (const entry of row.regularDoctor) {
      if (!entryApplies(entry, symptom, medicines)) continue;
      const say = entry.id === 'doctor_pcp' ? primaryCareSay(followUpWhen, entry.say) : entry.say;
      return {
        destination: 'call_regular_doctor',
        source: 'table',
        column: 'regular_doctor',
        conditionId: row.conditionId,
        entryId: entry.id,
        ...(say ? { say } : {}),
        ...(entry.toConfirm ? { toConfirm: true } : {}),
      };
    }
  }
  // A symptom described as severe, worse or not tolerable is never "expected".
  const severeWords = symptom.clauses.some((c) => [...c.all].some((w) => EXPECTED_BLOCKERS.has(w)));
  for (const row of severeWords ? [] : rows) {
    for (const entry of row.expected) {
      if (!entryApplies(entry, symptom, medicines)) continue;
      return {
        destination: 'expected',
        source: 'table',
        column: 'expected',
        conditionId: row.conditionId,
        entryId: entry.id,
        ...(entry.toConfirm ? { toConfirm: true } : {}),
      };
    }
  }
  return null;
}

function toResult(candidate: Candidate, input: ResolveWhereToGoInput, config: WhereToGoConfig | null): WhereToGoResult {
  const inEd = input.setting === 'in_ed';
  // The contact to name after the line, by destination (never in the ED).
  const contact = inEd
    ? null
    : candidate.destination === 'call_ed_follow_up_office'
      ? input.officeContact ?? null
      : candidate.destination === 'call_regular_doctor'
        ? input.doctorContact ?? null
        : null;
  const line = lineForResult({
    destination: candidate.destination,
    source: candidate.source,
    column: candidate.column,
    language: input.language,
    channel: input.channel ?? 'sms',
    setting: input.setting,
    todayTier: input.todayTier,
    say: candidate.say,
    config,
    contact,
  });
  return {
    destination: candidate.destination,
    line,
    numberKey: inEd ? null : numberKeyFor(candidate.destination),
    source: candidate.source,
    ...(candidate.entryId
      ? {
          matched: {
            ...(candidate.conditionId ? { conditionId: candidate.conditionId } : {}),
            column: candidate.column,
            entryId: candidate.entryId,
            ...(candidate.toConfirm ? { toConfirm: true } : {}),
            ...(candidate.deferredFrom ? { deferredFrom: candidate.deferredFrom } : {}),
          },
        }
      : {}),
  };
}

/**
 * Where should this patient go for what they just reported? Never less urgent
 * than `todayTier`; in the ED the line is always the nurse-or-doctor line.
 */
export function resolveWhereToGo(
  input: ResolveWhereToGoInput,
  config: WhereToGoConfig | null = loadWhereToGoConfig()
): WhereToGoResult {
  const symptom = foldSymptom(input.symptom ?? '');
  const rows = config ? rowsFor(config, input.conditionIds ?? []) : [];
  const sms = (input.channel ?? 'sms') === 'sms';
  const officeOpen = isOfficeOpen(input.officeHours, input.now);
  const medicines = input.medicines ?? [];
  const plan = rows.length === 0 ? input.planRow : undefined;
  const chestCheck = input.chestCheck === true;
  const lines911 = paper911Lines(config, input.paperWarnings);
  let chosen: Candidate | null = config ? call911Candidate(config, rows, symptom, sms, chestCheck, lines911) : null;
  if (!chosen && plan) chosen = planCandidate(config, plan, symptom, true);
  if (!chosen) {
    const er = config ? erCandidate(rows, symptom, sms, chestCheck, lines911) : { found: null, deferred: null };
    if (!er.found && plan) er.found = planCandidate(config, plan, symptom, false);
    const paper = paperCandidate(config, rows, input.paperWarnings ?? [], symptom);
    if (er.found && paper) {
      // Equal urgency: the patient's own papers are the ground truth.
      chosen = DESTINATION_URGENCY[er.found.destination] > DESTINATION_URGENCY[paper.destination] ? er.found : paper;
    } else {
      chosen = er.found ?? paper;
    }
    if (!chosen && er.deferred) {
      // A fallback row's sign stepped aside: the patient's own rows answer, and
      // the pick is marked to confirm (never a silent less-urgent answer).
      const own = tableCandidate(
        rows.filter((r) => !FALLBACK_ROW_IDS.has(r.conditionId)),
        symptom,
        officeOpen,
        medicines,
        input.followUpWhen
      );
      chosen = own ? { ...own, toConfirm: true, deferredFrom: er.deferred.entryId } : er.deferred;
    }
  }
  if (!chosen && config) chosen = tableCandidate(rows, symptom, officeOpen, medicines, input.followUpWhen);

  const fallback: Candidate = {
    destination: defaultDestination(input.todayTier, input.symptomDefault === true && input.setting === 'at_home', officeOpen),
    source: 'default',
    column: 'er_key',
  };
  let result = toResult(chosen ?? fallback, input, config);
  if (!chosen) delete result.matched;
  if (!meetsTodayTier(result, input.todayTier)) {
    result = toResult(fallback, input, config);
    delete result.matched;
  }
  return result;
}

/**
 * The patient's where-to-go condition ids, from the existing knowledge-bank
 * resolution and the keyed diagnosis (plan 6.2.4). `teaching` is what the WHERE
 * TO GO block teaches: the bank's conditions when the chart narrowed them to
 * one or two, else the keyed fallback row (an un-narrowed infection would
 * otherwise teach four rows of signs). `resolving` is every row a reported
 * symptom is checked against (bank rows plus the keyed fallback), so a more
 * urgent match is never missed.
 */
export function whereToGoConditionIds(input: {
  kbConditionIds?: readonly string[] | null;
  edDiagnosis?: string | null;
}): { teaching: string[]; resolving: string[] } {
  const kb = [...new Set((input.kbConditionIds ?? []).filter(Boolean))];
  const keyed =
    input.edDiagnosis === 'abdominal_pain_normal_workup' ||
    input.edDiagnosis === 'chest_pain_normal_workup' ||
    input.edDiagnosis === 'infection_antibiotics'
      ? input.edDiagnosis
      : null;
  const teaching = kb.length > 0 && kb.length <= 2 ? kb : keyed ? [keyed] : kb.slice(0, 2);
  const resolving = [...new Set([...kb, ...(keyed ? [keyed] : [])])];
  return { teaching, resolving };
}

/**
 * The escalation paths' entry point: where to send the patient for what they
 * reported, given the conversation's resolved inputs. `spokenLine` is the line
 * to say: the resolver's for a table or paper match, and always in the ED
 * (invariant 8); undefined when the table did not know the symptom, so the
 * caller keeps today's line. `recordedDestination` is what the escalation row
 * stores (never in the ED, never `expected`).
 */
export function resolveForConversation(
  conversation: WhereToGoConversation,
  symptom: string,
  todayTier: TodayTier | undefined,
  now: Date = new Date(),
  config: WhereToGoConfig | null = loadWhereToGoConfig(),
  options: {
    /**
     * R1-07: the words are a reported symptom. An at-home YELLOW the table does
     * not know then gets a line too (the ED follow-up office while open, else
     * back to the ED). The chest check's own YELLOW and non-symptom alerts
     * (a ride, a refill) leave this off and keep today's line.
     */
    symptomDefault?: boolean;
  } = {}
): {
  result: WhereToGoResult;
  spokenLine?: string;
  recordedDestination?: Exclude<WhereToGoDestination, 'expected'>;
} {
  const result = resolveWhereToGo(
    {
      conditionIds: conversation.conditionIds,
      paperWarnings: conversation.paperWarnings,
      ...(conversation.officeContact ? { officeContact: conversation.officeContact } : {}),
      ...(conversation.doctorContact ? { doctorContact: conversation.doctorContact } : {}),
      symptom,
      now,
      officeHours: conversation.officeHours,
      ...(conversation.medicines ? { medicines: conversation.medicines } : {}),
      ...(conversation.planRow ? { planRow: conversation.planRow } : {}),
      ...(conversation.chestCheck ? { chestCheck: true } : {}),
      ...(conversation.followUpWhen ? { followUpWhen: conversation.followUpWhen } : {}),
      setting: conversation.setting,
      language: conversation.language ?? 'en',
      channel: conversation.channel ?? 'voice',
      ...(todayTier ? { todayTier } : {}),
      ...(options.symptomDefault ? { symptomDefault: true } : {}),
    },
    config
  );
  const inEd = conversation.setting === 'in_ed';
  const symptomYellowDefault = options.symptomDefault === true && todayTier === 'yellow' && result.source === 'default';
  return {
    result,
    ...(inEd || result.source !== 'default' || symptomYellowDefault ? { spokenLine: result.line } : {}),
    ...(!inEd && result.destination !== 'expected'
      ? { recordedDestination: result.destination as Exclude<WhereToGoDestination, 'expected'> }
      : {}),
  };
}
