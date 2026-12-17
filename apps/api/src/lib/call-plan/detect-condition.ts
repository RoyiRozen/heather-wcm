/**
 * Papers-first call plan (WS-D): the deterministic condition read from the papers
 * (PLAN 6.4.2, D12, D17). Pure (no I/O, no clock, no env, no model).
 *
 * Detection order, first hit wins:
 *  1. the visit diagnosis: the parse's diagnoses, then page lines labelled
 *     "Diagnosis:", "Your diagnosis:", "Today's visit diagnosis:", or "diagnosed with ...";
 *  2. the chief complaint: "Chief complaint:", "Reason for visit:", "You came to the
 *     emergency department with ...", "seen in the emergency department for ...";
 *  3. signals: an antibiotic started (the infection family); a negative CT of the
 *     abdomen and pelvis or a negative right upper quadrant ultrasound (abdominal
 *     pain); negative troponins and a normal chest X-ray (chest pain).
 * Text maps to knowledge-bank ids through `resolveKbConditions` (the bank's own
 * TEXT_TO_KB words), so the plan, the bank and today's keyed narrowing agree.
 *
 * The label is always the papers' own words. A signal names no diagnosis, so its
 * label is the neutral generic one: Heather never names a diagnosis the papers do
 * not name (safety invariant 3).
 */
import {
  ED_KB_CONDITION_IDS,
  resolveKbConditions,
  type EdKbConditionId,
} from '../ed-knowledge';
import type { CallPlanCondition } from '../../../../../packages/triage/src/call-plan/types';
import { GENERIC_PLAN_LABEL } from '../../../../../packages/triage/src/call-plan/lines';
import {
  conditionFamilyOf,
  foldText,
  hasNegation,
  hasPhrase,
  namesAntibiotic,
} from '../../../../../packages/triage/src/call-plan/words';
import {
  WHERE_TO_GO_CONDITION_IDS,
  type WhereToGoConditionId,
} from '../../../../../packages/triage/src/where-to-go/types';

export interface DetectConditionInput {
  pageTexts: readonly string[];
  /** The page-checked parse's diagnoses, when there is a parse. */
  diagnoses?: readonly string[];
  /** Medicines started or prescribed today (parse START bucket, paper facts START, or the flat list). */
  medicinesStarted?: readonly string[];
  /**
   * The site's enabled knowledge-bank conditions (`resolveEdKnowledgeSite(org).enabled`).
   * Only filters `kbConditionIds`; the where-to-go row is read from the words either way.
   */
  enabledKb?: readonly EdKbConditionId[];
}

const DIAGNOSIS_LINE = /^\s*[-*•]?\s*(?:your\s+|today'?s\s+(?:visit\s+)?|visit\s+|discharge\s+|final\s+|primary\s+|principal\s+|ed\s+)?(?:diagnosis|diagnoses|impression|diagn[oó]stico)\s*:\s*(.+)$/i;
const DIAGNOSED_WITH = /\bdiagnosed with\s+([^.;\n]+)/i;
const CHIEF_COMPLAINT_LINE = /^\s*[-*•]?\s*(?:chief complaint|reason for (?:your )?visit|motivo de (?:la )?visita)\s*:\s*(.+)$/i;
const CAME_WITH = /\b(?:came to the emergency (?:department|room) with|(?:were\s+)?seen in the emergency (?:department|room) for(?: symptoms of)?|(?:ed|er|emergency department) visit for)\s+([^.;\n]+)/i;

const NEGATIVE_RESULT = /\b(normal|negative|did not show|didn t show|no acute|no evidence|unremarkable|reassuring|was clear|were clear)\b/;
const CT_ABDOMEN = /\b(ct|cat scan|computed tomography)\b.*\b(abdomen|abdominal|pelvis|belly)\b|\b(abdomen|abdominal|pelvis|belly)\b.*\b(ct|cat scan)\b/;
const RUQ_ULTRASOUND = /\b(right upper quadrant|ruq)\b.*\bultrasound\b|\bultrasound\b.*\b(right upper quadrant|ruq|gallbladder)\b/;
const TROPONIN = /\btroponins?\b/;
const CHEST_XRAY = /\b(chest x ray|chest xray|cxr|chest radiograph)\b/;
const PRESCRIBED = /\b(prescrib\w*|start\w*|take|taking)\b/;

const ROW_IDS = new Set<string>(WHERE_TO_GO_CONDITION_IDS);
const ALL_KB: EdKbConditionId[] = [...ED_KB_CONDITION_IDS];

function lines(pageTexts: readonly string[]): string[] {
  return pageTexts.flatMap((t) => (typeof t === 'string' ? t : '').split(/\r?\n/));
}

/** "Abdominal pain; Uterine fibroids" -> ["Abdominal pain", "Uterine fibroids"], trimmed, parentheses kept. */
function splitParts(text: string): string[] {
  return text
    .split(/[;,\n]|\s+-\s+/)
    .map((p) => p.trim().replace(/[.:]+$/, '').trim())
    .filter((p) => p.length > 0 && p.length <= 120);
}

function withoutParentheses(text: string): string {
  return text.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

/** A cue that what follows (or, for the after-forms, what came before) is NOT the diagnosis. */
const NEGATION_CUE = /\b(ruled out|excluded|unlikely|negative for|negative|rule out|r\/o|no evidence of|without|not|no|denies)\b/i;
/** Cues written after the thing they negate ("UTI ruled out"). */
const NEGATION_AFTER = new Set(['ruled out', 'excluded', 'unlikely', 'negative']);

/**
 * R1 WSD-P1-4: the words of a diagnosis part that name the diagnosis. Parentheses
 * go first ("Abdominal pain (UTI ruled out)" reads as "Abdominal pain"); then a
 * negated tail goes ("Chest pain, not a heart attack" splits earlier; "Chest pain
 * without a heart cause" keeps "Chest pain"); a part that is all negation ("UTI
 * ruled out", "No fracture") reads as nothing.
 */
export function positiveDiagnosisText(part: string): string {
  const text = withoutParentheses(part);
  const cue = NEGATION_CUE.exec(text);
  if (!cue) return text;
  if (NEGATION_AFTER.has(cue[1].toLowerCase())) return '';
  return text.slice(0, cue.index).replace(/[\s,;:-]+$/, '').trim();
}

/** Knowledge-bank ids the words name (all conditions; the site filter comes later). */
function kbFromWords(text: string): EdKbConditionId[] {
  const raw = resolveKbConditions({ diagnosisText: text, enabled: ALL_KB });
  if (raw.length > 0) return raw;
  return resolveKbConditions({ diagnosisText: withoutParentheses(text), enabled: ALL_KB });
}

function rowFor(kb: readonly EdKbConditionId[]): WhereToGoConditionId | null {
  const rows = kb.filter((id): id is EdKbConditionId & WhereToGoConditionId => ROW_IDS.has(id));
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0];
  const families = new Set(rows.map((r) => conditionFamilyOf(r)));
  if (families.size === 1 && families.has('infection')) return 'infection_antibiotics';
  return rows[0];
}

function enabledFilter(kb: readonly EdKbConditionId[], enabled: readonly EdKbConditionId[] | undefined): string[] {
  const allow = new Set(enabled ?? ALL_KB);
  return kb.filter((id) => allow.has(id));
}

interface Candidate {
  text: string;
  source: CallPlanCondition['source'];
}

function diagnosisCandidates(input: DetectConditionInput): Candidate[] {
  const out: Candidate[] = [];
  for (const d of input.diagnoses ?? []) {
    if (typeof d === 'string') for (const p of splitParts(d)) out.push({ text: p, source: 'visit_diagnosis' });
  }
  for (const line of lines(input.pageTexts)) {
    const m = DIAGNOSIS_LINE.exec(line) ?? DIAGNOSED_WITH.exec(line);
    if (m) for (const p of splitParts(m[1])) out.push({ text: p, source: 'visit_diagnosis' });
  }
  return out;
}

function chiefComplaintCandidates(input: DetectConditionInput): Candidate[] {
  const out: Candidate[] = [];
  for (const line of lines(input.pageTexts)) {
    const m = CHIEF_COMPLAINT_LINE.exec(line) ?? CAME_WITH.exec(line);
    if (m) for (const p of splitParts(m[1])) out.push({ text: p, source: 'chief_complaint' });
  }
  return out;
}

function fromCandidates(candidates: Candidate[], input: DetectConditionInput): CallPlanCondition | null {
  if (candidates.length === 0) return null;
  // A candidate that maps to a where-to-go row wins over one that maps to nothing.
  for (const c of candidates) {
    const kb = kbFromWords(positiveDiagnosisText(c.text));
    const row = rowFor(kb);
    if (row) {
      return { label: c.text, kbConditionIds: enabledFilter(kb, input.enabledKb), whereToGoConditionId: row, source: c.source, quote: c.text };
    }
  }
  for (const c of candidates) {
    const kb = kbFromWords(positiveDiagnosisText(c.text));
    if (kb.length > 0) {
      return { label: c.text, kbConditionIds: enabledFilter(kb, input.enabledKb), whereToGoConditionId: null, source: c.source, quote: c.text };
    }
  }
  // The papers say only "infection" and an antibiotic was started: the infection row, in their words.
  const antibiotic = startedAntibiotic(input);
  if (antibiotic) {
    const named = candidates.find((c) => {
      const positive = foldText(positiveDiagnosisText(c.text));
      return hasPhrase(positive, 'infection') || hasPhrase(positive, 'infeccion');
    });
    if (named) {
      const kb = infectionKb(input);
      return { label: named.text, kbConditionIds: enabledFilter(kb, input.enabledKb), whereToGoConditionId: rowFor(kb) ?? 'infection_antibiotics', source: named.source, quote: named.text };
    }
  }
  // The papers name something outside the bank (a headache): a generic plan with their own label.
  // A part that is all negation ("UTI ruled out") names nothing.
  const first = candidates.find((c) => positiveDiagnosisText(c.text).length > 0);
  if (!first) return null;
  return { label: first.text, kbConditionIds: [], whereToGoConditionId: null, source: first.source, quote: first.text };
}

/** The medicine or page line that starts an antibiotic, if any. */
function startedAntibiotic(input: DetectConditionInput): string | undefined {
  return (
    (input.medicinesStarted ?? []).find((m) => typeof m === 'string' && namesAntibiotic(m)) ??
    lines(input.pageTexts).find((l) => namesAntibiotic(l) && !hasNegation(l) && PRESCRIBED.test(foldText(l)))
  );
}

/** The diagnosis words narrow the four infections (today's keyed rule); none = all four. */
function infectionKb(input: DetectConditionInput): EdKbConditionId[] {
  return resolveKbConditions({ edDiagnosis: 'infection_antibiotics', diagnosisText: (input.diagnoses ?? []).join('; '), enabled: ALL_KB });
}

function signalCondition(input: DetectConditionInput): CallPlanCondition | null {
  const all = lines(input.pageTexts);
  const antibioticLine = startedAntibiotic(input);
  if (antibioticLine) {
    const kb = infectionKb(input);
    return {
      label: GENERIC_PLAN_LABEL,
      kbConditionIds: enabledFilter(kb, input.enabledKb),
      whereToGoConditionId: rowFor(kb) ?? 'infection_antibiotics',
      source: 'medications',
      quote: antibioticLine.trim(),
    };
  }
  const folded = all.map((l) => ({ raw: l, f: foldText(l) }));
  const abdominal = folded.find(({ f }) => (CT_ABDOMEN.test(f) || RUQ_ULTRASOUND.test(f)) && NEGATIVE_RESULT.test(f));
  if (abdominal) {
    return {
      label: GENERIC_PLAN_LABEL,
      kbConditionIds: enabledFilter(['abdominal_pain'], input.enabledKb),
      whereToGoConditionId: 'abdominal_pain',
      source: 'inferred',
      quote: abdominal.raw.trim(),
    };
  }
  const troponin = folded.find(({ f }) => TROPONIN.test(f) && NEGATIVE_RESULT.test(f));
  const xray = folded.find(({ f }) => CHEST_XRAY.test(f) && NEGATIVE_RESULT.test(f));
  if (troponin && xray) {
    return {
      label: GENERIC_PLAN_LABEL,
      kbConditionIds: enabledFilter(['low_risk_chest_pain'], input.enabledKb),
      whereToGoConditionId: 'low_risk_chest_pain',
      source: 'inferred',
      quote: troponin.raw.trim(),
    };
  }
  return null;
}

/**
 * The condition the papers name, with its source and the page words it came from.
 * null = nothing detectable (the generic paper-only plan plus `needsRaReview`).
 */
export function detectCallPlanCondition(input: DetectConditionInput): CallPlanCondition | null {
  const visit = fromCandidates(diagnosisCandidates(input), input);
  if (visit) return visit;
  const chief = fromCandidates(chiefComplaintCandidates(input), input);
  if (chief) return chief;
  return signalCondition(input);
}

