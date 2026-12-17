/**
 * Papers-first call plan (WS-D): the validator, the safety core (PLAN 6.4.4,
 * safety invariant 3). Pure: no I/O, no clock (the builder passes `builtAt`),
 * no env reads, never logs (the plan and the pages hold PHI).
 *
 * The model's plan is never trusted. Every value is rebuilt field by field:
 * - Every medicine, dose, frequency, duration, appointment, date and phone number
 *   is on the pages (the discharge-photos and enrollment-scan page checks:
 *   `verifyParsedAgainstPages`, `verifyFactAgainstText`, `drugNameOf`), or comes
 *   from the knowledge bank, the medication reference or the where-to-go table
 *   with a source id that exists.
 * - `reasoning` text is allowed only for plain explanations and key-point wording:
 *   no digits (so no dose, number, date or time), no medicine the plan did not
 *   keep, no diagnosis the papers do not print, never an antibiotic word when the
 *   papers start no antibiotic, never a warning sign.
 * - Warning signs come only from the papers, the table or the bank. A sign is
 *   never added by reasoning and never moved to a less urgent column (an ER-level
 *   sign found in an office or doctor column moves back up to the ER column).
 * - The condition is the deterministic one read from the papers; the model can
 *   never name a diagnosis the papers do not name. Nothing detectable: the
 *   generic paper-only plan plus `needsRaReview`.
 * - Home (CONTINUE) and STOP medicines never enter `medicines[]` (D7).
 * - The patient's own phone number is never a referral or appointment number.
 * - The ER action, its 911 flag, the catch-all line and the home-medicines note
 *   are fixed text from the table or `lines.ts`, never model output.
 * A failing value is dropped and counted in `dropped` (counts only) and
 * `droppedPaths` (paths only); required parts are filled from the table, the
 * bank or the papers and listed in `gaps`.
 */
import { drugNameOf, verifyFactAgainstText } from '../discharge-photos/facts';
import type { PhotoFact } from '../discharge-photos/types';
import type { DischargeSummaryParsed } from '../enrollment-scan/types';
import { verifyParsedAgainstPages } from '../enrollment-scan/verify';
import { TEACH_BACK_TOPICS, type TeachBackTopic } from '../../../storage/src/schema';
import {
  WHERE_TO_GO_CONDITION_IDS,
  type LocalizedText,
  type WhereToGoConditionId,
  type WhereToGoRow,
} from '../where-to-go/types';
import {
  KB_ER_SECTIONS,
  type CallPlanKbEntry,
  type CallPlanKbSection,
  type CallPlanTableColumn,
  type CallPlanTableEntry,
  type CallPlanValidationInput,
} from './inputs';
import {
  CATCH_ALL_FALLBACK,
  ER_ACTION_CHEST_FALLBACK,
  ER_ACTION_FALLBACK,
  GENERIC_PLAN_LABEL,
  HOME_MEDICINES_NOTE,
} from './lines';
import {
  CALL_PLAN_VERSION,
  type CallPlan,
  type CallPlanCondition,
  type CallPlanFollowUp,
  type CallPlanGap,
  type CallPlanMedicine,
  type CallPlanProvenance,
  type CallPlanProvenanceKind,
  type CallPlanSign,
  type CallPlanSymptomFamily,
  type CallPlanTeachBackTopic,
  type CallPlanValidation,
  type CallPlanVisit,
} from './types';
import {
  AS_NEEDED_CUES,
  BANNED_PHRASES,
  DATE_WORDS,
  DIAGNOSIS_TERM_FAMILY,
  HOME_MEDICINE_HEADING_CUES,
  HOME_MEDICINE_LINE_CUES,
  NOT_DRUG_WORDS,
  conditionFamilyOf,
  contentWords,
  derivedFrom,
  foldText,
  hasAnyPhrase,
  hasNegation,
  PCP_WORDS,
  hasPhrase,
  namesAntibiotic,
  numbersIn,
  phoneDigits,
  phonesIn,
  timesPerDay,
  wordShare,
  type CallPlanConditionFamily,
} from './words';

type DroppedKind = keyof CallPlan['dropped'];

const MAX_ER_KEY = 4;
const MIN_ER_KEY = 2;
const MAX_KEY_POINTS = 3;
const MAX_TEXT = 300;
const SYMPTOM_FAMILIES: readonly CallPlanSymptomFamily[] = ['chest', 'breathing', 'heart_rhythm'];
const PROVENANCE_KINDS: readonly CallPlanProvenanceKind[] = [
  'paper',
  'kb',
  'medication_reference',
  'medication_limits',
  'where_to_go',
  'reasoning',
];

// ============================================================================
// Defensive readers (the candidate is untrusted JSON)
// ============================================================================

type Obj = Record<string, unknown>;

function obj(x: unknown): Obj | null {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Obj) : null;
}

function arr(x: unknown): unknown[] {
  return Array.isArray(x) ? x : [];
}

function str(x: unknown): string | undefined {
  if (typeof x !== 'string') return undefined;
  const t = x.trim();
  return t.length > 0 && t.length <= MAX_TEXT ? t : undefined;
}

function readProvenance(x: unknown): CallPlanProvenance | null {
  const o = obj(x);
  if (!o) return null;
  const kind = o.kind;
  if (typeof kind !== 'string' || !(PROVENANCE_KINDS as readonly string[]).includes(kind)) return null;
  const p: CallPlanProvenance = { kind: kind as CallPlanProvenanceKind };
  const ref = str(o.ref);
  const quote = str(o.quote);
  if (ref) p.ref = ref;
  if (quote) p.quote = quote;
  const pages = arr(o.pages).filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 50);
  if (pages.length > 0) p.pages = [...new Set(pages)].sort((a, b) => a - b);
  return p;
}

// ============================================================================
// The run context
// ============================================================================

interface Report {
  violations: number;
  droppedPaths: string[];
  dropped: CallPlan['dropped'];
  /** Whole medicines dropped for a reason other than being a home or STOP medicine (they need the RA's eye). */
  medicinesNeedingReview: number;
}

interface Ctx {
  pages: string[];
  language: 'en' | 'es';
  foldedPages: string;
  input: CallPlanValidationInput;
  condition: CallPlanCondition;
  family: CallPlanConditionFamily;
  row: WhereToGoRow | null;
  /** Condition ids a table or bank citation may come from. */
  allowedConditionIds: Set<string>;
  patientPhones: Set<string>;
  /** Every known medicine word (reference generics and brands, antibiotics, paper medicines). */
  drugVocabulary: string[];
  /** Folded names of the medicines the plan kept (names and other names). */
  keptMedicineWords: Set<string>;
  /** The papers start or name an antibiotic (a kept antibiotic medicine, or a printed antibiotic line). */
  hasAntibiotic: boolean;
  report: Report;
  quoteCache: Map<string, boolean>;
  homeCache: Map<string, boolean>;
}

function drop(ctx: Ctx, kind: DroppedKind, path: string): void {
  ctx.report.violations += 1;
  ctx.report.dropped[kind] += 1;
  ctx.report.droppedPaths.push(path);
}

function emptyDropped(): CallPlan['dropped'] {
  return { medicine: 0, dose: 0, appointment: 0, phone: 0, sign: 0, keyPoint: 0, condition: 0, visit: 0 };
}

// ============================================================================
// Page checks (reuse: the enrollment scan's page check and the photo facts)
// ============================================================================

type QuoteKind = 'warning_sign' | 'instruction' | 'diagnosis' | 'follow_up';

const QUOTE_FIELD: Record<QuoteKind, 'warningSymptoms' | 'instructions' | 'diagnoses' | 'followUp'> = {
  warning_sign: 'warningSymptoms',
  instruction: 'instructions',
  diagnosis: 'diagnoses',
  follow_up: 'followUp',
};

/** Share of a quote's words that must sit in one spot on a page (one to three adjacent lines). */
const QUOTE_SPOT_SHARE = 0.8;

/**
 * The quote sits in one spot: its numbers and most of its words are on one page
 * line or two or three adjacent lines. The scan's page check (below) is a
 * page-wide word share; a provenance quote must be text that is really there.
 */
function quoteInOneSpot(ctx: Ctx, quote: string): boolean {
  const words = contentWords(quote);
  const nums = numbersIn(quote);
  if (words.length === 0) return false;
  for (const page of ctx.pages) {
    const lines = (page ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = 0; i < lines.length; i += 1) {
      for (let span = 1; span <= 3 && i + span <= lines.length; span += 1) {
        const window = lines.slice(i, i + span).join(' ');
        const windowNumbers = new Set(numbersIn(window));
        if (!nums.every((n) => windowNumbers.has(n))) continue;
        if (wordShare(words, contentWords(window)) >= QUOTE_SPOT_SHARE) return true;
      }
    }
  }
  return false;
}

/**
 * The smallest page window (one to three adjacent lines, one line first) that
 * holds the quote, by the same rule as `quoteInOneSpot`; null when none does.
 */
function quoteWindow(ctx: Ctx, quote: string): string | null {
  const words = contentWords(quote);
  const nums = numbersIn(quote);
  if (words.length === 0) return null;
  for (let span = 1; span <= 3; span += 1) {
    for (const page of ctx.pages) {
      const lines = (page ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
      for (let i = 0; i + span <= lines.length; i += 1) {
        const window = lines.slice(i, i + span).join(' ');
        const windowNumbers = new Set(numbersIn(window));
        if (!nums.every((n) => windowNumbers.has(n))) continue;
        if (wordShare(words, contentWords(window)) >= QUOTE_SPOT_SHARE) return window;
      }
    }
  }
  return null;
}

/**
 * The quote is on the pages: in one spot (above), and through the enrollment
 * scan's page check (numbers, negation parity with the page sentence, never a
 * suspicious line).
 */
function quoteOnPages(ctx: Ctx, quote: string, kind: QuoteKind): boolean {
  const key = `${kind}\u0000${quote}`;
  const cached = ctx.quoteCache.get(key);
  if (cached !== undefined) return cached;
  let ok = quoteInOneSpot(ctx, quote);
  if (ok) {
    const field = QUOTE_FIELD[kind];
    const parsed = { rawText: '', extractedAt: '', [field]: [quote] } as unknown as DischargeSummaryParsed;
    const checked = verifyParsedAgainstPages(parsed, ctx.pages, { joinedText: '', language: ctx.language });
    const kept = (checked.parsed[field] as string[] | undefined) ?? [];
    ok = kept.includes(quote.trim());
  }
  ctx.quoteCache.set(key, ok);
  return ok;
}

/** A structured follow-up checked on the pages; returns the fields that survived. */
function followUpOnPages(
  ctx: Ctx,
  f: { provider?: string; specialty?: string; date?: string; time?: string; location?: string; phone?: string }
): { provider?: string; specialty?: string; date?: string; time?: string; location?: string; phone?: string } | null {
  const parsed = { rawText: '', extractedAt: '', followUpsStructured: [f] } as unknown as DischargeSummaryParsed;
  const checked = verifyParsedAgainstPages(parsed, ctx.pages, { joinedText: '', language: ctx.language });
  const kept = checked.parsed.followUpsStructured ?? [];
  return kept.length > 0 ? (kept[0] as typeof f) : null;
}

function medicationFact(text: string): PhotoFact {
  return { id: 'call-plan', section: 'medication', text, directive: 'start', verified: false, source: 'photo' };
}

/** Page lines (raw) with their page number. */
function pageLines(ctx: Ctx): Array<{ page: number; line: string; folded: string; index: number }> {
  const out: Array<{ page: number; line: string; folded: string; index: number }> = [];
  ctx.pages.forEach((text, i) => {
    (text ?? '').split(/\r?\n/).forEach((line, index) => out.push({ page: i + 1, line, folded: foldText(line), index }));
  });
  return out;
}

// ============================================================================
// Text checks
// ============================================================================

/** Diagnosis words in the text that are not printed on the pages (and not allowed by `ownFamily`). */
function unprintedDiagnosis(ctx: Ctx, text: string, ownFamilyAllowed: boolean): boolean {
  let folded = foldText(text);
  for (const { term, family } of DIAGNOSIS_TERM_FAMILY) {
    if (!hasPhrase(folded, term)) continue;
    const printed = hasPhrase(ctx.foldedPages, term);
    const own = ownFamilyAllowed && family === ctx.family && family !== 'other';
    if (!printed && !own) return true;
    // Remove the matched term so a shorter term inside it is not judged again.
    folded = ` ${folded} `.replace(` ${foldText(term)} `, ' ').trim();
  }
  return false;
}

/**
 * Medicine words in the text that the plan did not keep. A word printed in the
 * text's own page quote is allowed unless that medicine is a home or STOP
 * medicine (D7: Heather never walks through those).
 */
function unkeptMedicine(ctx: Ctx, text: string, quote: string | undefined): boolean {
  const folded = foldText(text);
  const foldedQuote = quote ? foldText(quote) : '';
  for (const word of ctx.drugVocabulary) {
    if (!hasPhrase(folded, word)) continue;
    if (ctx.keptMedicineWords.has(word)) continue;
    if (foldedQuote && hasPhrase(foldedQuote, word) && !isHomeOrStopMedicine(ctx, word)) continue;
    return true;
  }
  return false;
}

function hasPatientPhone(ctx: Ctx, text: string): boolean {
  return phonesIn(text).some((d) => ctx.patientPhones.has(d));
}

/**
 * Rules every kept text obeys, whatever its source. `quote` is the text's own page
 * quote (paper provenance only): what the quote prints may be said.
 */
function commonTextOk(ctx: Ctx, text: string, opts: { ownFamilyAllowed: boolean; quote?: string }): boolean {
  if (hasAnyPhrase(text, BANNED_PHRASES)) return false;
  if (hasPatientPhone(ctx, text)) return false;
  if (namesAntibiotic(text) && !ctx.hasAntibiotic && !(opts.quote && namesAntibiotic(opts.quote))) return false;
  if (unkeptMedicine(ctx, text, opts.quote)) return false;
  if (unprintedDiagnosis(ctx, text, opts.ownFamilyAllowed)) return false;
  return true;
}

/** Plain explanation with no source: no digits, no dates, nothing a source would have to back. */
function reasoningTextOk(ctx: Ctx, text: string): boolean {
  if (/\d/.test(text)) return false;
  if (hasAnyPhrase(text, DATE_WORDS)) return false;
  return commonTextOk(ctx, text, { ownFamilyAllowed: false });
}

function kbConditionAllowed(ctx: Ctx, entry: CallPlanKbEntry): boolean {
  return entry.conditionId === null || ctx.allowedConditionIds.has(entry.conditionId);
}

function tableConditionAllowed(ctx: Ctx, entry: CallPlanTableEntry): boolean {
  return ctx.allowedConditionIds.has(entry.conditionId);
}

interface AllowedSources {
  paper?: QuoteKind;
  kb?: ReadonlySet<CallPlanKbSection>;
  table?: ReadonlySet<CallPlanTableColumn>;
  medicationReference?: boolean;
  reasoning?: boolean;
  /**
   * Share of the text's words that must be in its source. Signs use SIGN_SHARE, so a
   * cited sign can never carry an extra, unsourced sign in its wording.
   */
  minShare?: number;
}

/** Plain rewording of a sourced point. */
const TEXT_SHARE = 0.6;
/** A warning sign keeps its source's words (plain wording of the same sign only). */
const SIGN_SHARE = 0.75;

/**
 * Is this text, with this provenance, allowed here? Returns the provenance to keep
 * (cleaned) or null. Never throws.
 */
function checkSourcedText(ctx: Ctx, text: string, prov: CallPlanProvenance | null, allowed: AllowedSources): CallPlanProvenance | null {
  if (!prov) return null;
  const share = allowed.minShare ?? TEXT_SHARE;
  switch (prov.kind) {
    case 'paper': {
      if (!allowed.paper || !prov.quote) return null;
      if (!quoteOnPages(ctx, prov.quote, allowed.paper)) return null;
      if (!derivedFrom(text, prov.quote, share)) return null;
      if (!commonTextOk(ctx, text, { ownFamilyAllowed: false, quote: prov.quote })) return null;
      return { kind: 'paper', quote: prov.quote, ...(prov.pages ? { pages: prov.pages } : {}) };
    }
    case 'kb': {
      if (!allowed.kb || !prov.ref) return null;
      const entry = ctx.input.references.kb.get(prov.ref);
      if (!entry || !allowed.kb.has(entry.section) || !kbConditionAllowed(ctx, entry)) return null;
      if (!derivedFrom(text, entry.text, share)) return null;
      if (!commonTextOk(ctx, text, { ownFamilyAllowed: true })) return null;
      return { kind: 'kb', ref: entry.id };
    }
    case 'where_to_go': {
      if (!allowed.table || !prov.ref) return null;
      const entry = ctx.input.references.tableEntries.get(prov.ref);
      if (!entry || !allowed.table.has(entry.column) || !tableConditionAllowed(ctx, entry)) return null;
      if (!derivedFrom(text, entry.text.en, share) && !derivedFrom(text, entry.text.es, share)) return null;
      if (!commonTextOk(ctx, text, { ownFamilyAllowed: true })) return null;
      return { kind: 'where_to_go', ref: entry.ref };
    }
    case 'medication_reference': {
      if (!allowed.medicationReference || !prov.ref) return null;
      const med = ctx.input.references.medicineById.get(prov.ref);
      if (!med) return null;
      const keptName = [...med.generics, ...med.brands].some((n) => ctx.keptMedicineWords.has(foldText(n)));
      if (!keptName) return null;
      const sources = [med.indication, med.howToTake, med.displayName];
      if (!sources.some((s) => derivedFrom(text, s, share))) return null;
      if (!commonTextOk(ctx, text, { ownFamilyAllowed: true })) return null;
      return { kind: 'medication_reference', ref: med.id };
    }
    case 'reasoning': {
      if (!allowed.reasoning) return null;
      return reasoningTextOk(ctx, text) ? { kind: 'reasoning' } : null;
    }
    default:
      return null;
  }
}

// ============================================================================
// Condition
// ============================================================================

const GENERIC_CONDITION: CallPlanCondition = {
  label: GENERIC_PLAN_LABEL,
  kbConditionIds: [],
  whereToGoConditionId: null,
  source: 'inferred',
};

function isRowId(x: unknown): x is WhereToGoConditionId {
  return typeof x === 'string' && (WHERE_TO_GO_CONDITION_IDS as readonly string[]).includes(x);
}

/** The condition is the deterministic one; a candidate that disagrees is a violation. */
function resolveCondition(candidate: Obj | null, input: CallPlanValidationInput, report: Report): CallPlanCondition {
  const detected = input.detected;
  const c = obj(candidate?.condition);
  const final: CallPlanCondition = detected
    ? {
        label: detected.label,
        kbConditionIds: [...detected.kbConditionIds],
        whereToGoConditionId: isRowId(detected.whereToGoConditionId) ? detected.whereToGoConditionId : null,
        source: detected.source,
        ...(detected.quote ? { quote: detected.quote } : {}),
      }
    : { ...GENERIC_CONDITION, kbConditionIds: [] };
  if (!c) return final;
  const candidateRow = c.whereToGoConditionId ?? null;
  const candidateKb = arr(c.kbConditionIds).filter((x): x is string => typeof x === 'string');
  const allowedKb = new Set(final.kbConditionIds);
  const disagrees =
    (candidateRow ?? null) !== (final.whereToGoConditionId ?? null) || candidateKb.some((id) => !allowedKb.has(id));
  if (disagrees) {
    report.violations += 1;
    report.dropped.condition += 1;
    report.droppedPaths.push('condition');
  }
  return final;
}

// ============================================================================
// Medicines (D7: started or recommended today only)
// ============================================================================

interface PageMention {
  page: number;
  index: number;
  line: string;
  folded: string;
}

function mentionsOf(ctx: Ctx, drug: string): PageMention[] {
  return pageLines(ctx).filter((l) => hasPhrase(l.folded, drug));
}

/** The nearest heading-like line above a mention (short, no digits, or ending in a colon). */
function headingAbove(ctx: Ctx, m: PageMention): string | null {
  const lines = (ctx.pages[m.page - 1] ?? '').split(/\r?\n/);
  for (let i = m.index - 1; i >= 0 && i >= m.index - 12; i -= 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const words = foldText(raw).split(' ').filter(Boolean);
    const looksLikeHeading = raw.endsWith(':') || (!/\d/.test(raw) && words.length <= 6 && !/^[-*•]/.test(raw));
    if (looksLikeHeading) return raw;
  }
  return null;
}

/** Every mention of the drug on the pages sits under a home, CONTINUE or STOP heading, or says so itself. */
function isHomeOrStopMedicine(ctx: Ctx, drug: string): boolean {
  const cached = ctx.homeCache.get(drug);
  if (cached !== undefined) return cached;
  const result = homeOrStop(ctx, drug);
  ctx.homeCache.set(drug, result);
  return result;
}

function homeOrStop(ctx: Ctx, drug: string): boolean {
  const facts = ctx.input.papers.paperFacts?.medications ?? [];
  const mine = facts.filter((m) => drugNameOf(m.name) === drug);
  if (mine.length > 0) {
    if (mine.some((m) => m.action === 'start' || m.action === 'change')) return false;
    if (mine.every((m) => m.action === 'continue' || m.action === 'stop')) return true;
  }
  const parsed = ctx.input.papers.parsed;
  if (parsed) {
    const has = (list: string[] | undefined) => (list ?? []).some((t) => drugNameOf(t) === drug);
    const started = has(parsed.medicationsToStart);
    if (!started && (has(parsed.medicationsToContinue) || has(parsed.medicationsToStop))) return true;
  }
  const mentions = mentionsOf(ctx, drug);
  if (mentions.length === 0) return false;
  return mentions.every((m) => {
    if (hasAnyPhrase(m.line, HOME_MEDICINE_LINE_CUES)) return true;
    const heading = headingAbove(ctx, m);
    return heading !== null && hasAnyPhrase(heading, HOME_MEDICINE_HEADING_CUES);
  });
}

/** The page lines around each mention of the drug (the line and the next two). */
function drugContext(ctx: Ctx, drug: string): string {
  const parts: string[] = [];
  for (const m of mentionsOf(ctx, drug)) {
    const lines = (ctx.pages[m.page - 1] ?? '').split(/\r?\n/);
    parts.push(lines.slice(m.index, m.index + 3).join(' '));
  }
  for (const m of ctx.input.papers.paperFacts?.medications ?? []) {
    if (drugNameOf(m.name) === drug) parts.push([m.strength, m.instructions, m.duration].filter(Boolean).join(' '));
  }
  return parts.join('\n');
}

/** How to take it: every number near the drug on a page, the same times a day, never "as needed" for an antibiotic. */
function doseOk(ctx: Ctx, drug: string, howToTake: string): boolean {
  const context = drugContext(ctx, drug);
  const nums = numbersIn(howToTake);
  if (nums.length > 0) {
    const byWindow = verifyFactAgainstText(medicationFact(`${drug} ${howToTake}`), ctx.pages);
    const contextNumbers = new Set(numbersIn(context));
    const inContext = nums.every((n) => contextNumbers.has(n));
    if (!(byWindow && byWindow.verified) && !inContext) return false;
  }
  const said = timesPerDay(howToTake);
  if (said.size > 0) {
    const printed = timesPerDay(context);
    if (![...said].some((n) => printed.has(n))) return false;
  }
  if (namesAntibiotic(drug) && hasAnyPhrase(howToTake, AS_NEEDED_CUES)) return false;
  if (hasAnyPhrase(howToTake, DATE_WORDS) && !derivedFrom(howToTake, context)) return false;
  return commonTextOk(ctx, howToTake, { ownFamilyAllowed: false });
}

/**
 * R1 WSD-P0-2: how to take it says only what the medicine's own page line says.
 * Every content word and every number (number words read as digits) is on the
 * page window that holds the medicine's quote, and both agree on negation. So
 * "for three days", "until you feel better" and "a double dose if you miss one"
 * never survive unless that line prints them.
 */
function howToTakeOnOwnLine(ctx: Ctx, quote: string, howToTake: string): boolean {
  const window = quoteWindow(ctx, quote);
  if (!window) return false;
  const windowNumbers = new Set(numbersIn(window));
  if (!numbersIn(howToTake).every((n) => windowNumbers.has(n))) return false;
  const words = contentWords(howToTake);
  if (words.length > 0 && wordShare(words, contentWords(window)) < 1) return false;
  return hasNegation(howToTake) === hasNegation(window);
}

/** Another name is printed on the drug's own line, in the paper facts, or in the reference row for the drug. */
function otherNameOk(ctx: Ctx, drug: string, alias: string): boolean {
  const a = foldText(alias);
  if (!a || a === drug) return false;
  if (mentionsOf(ctx, drug).some((m) => hasPhrase(m.folded, a))) return true;
  for (const m of ctx.input.papers.paperFacts?.medications ?? []) {
    if (drugNameOf(m.name) === drug && m.commonNames.some((n) => foldText(n) === a)) return true;
  }
  return ctx.input.references.medicines.some((row) => {
    const generics = row.generics.map(foldText);
    if (!generics.some((g) => g === drug || g.split(' ').includes(drug))) return false;
    // Only a row for this one drug lends its brands (a combined row would pair names wrongly, F7).
    if (generics.length !== 1) return false;
    return row.brands.some((b) => foldText(b) === a);
  });
}

function asNeededOnPage(ctx: Ctx, drug: string): boolean {
  return hasAnyPhrase(drugContext(ctx, drug), AS_NEEDED_CUES);
}

interface KeptMedicine {
  med: CallPlanMedicine;
  raw: Obj;
  drug: string;
  path: string;
}

function validateMedicines(ctx: Ctx, candidate: Obj | null): CallPlanMedicine[] {
  const kept: KeptMedicine[] = [];
  const dropMedicine = (path: string): void => {
    drop(ctx, 'medicine', path);
    if (!path.endsWith(':home')) ctx.report.medicinesNeedingReview += 1;
  };
  arr(candidate?.medicines).forEach((raw, i) => {
    const path = `medicines[${i}]`;
    const m = obj(raw);
    const name = str(m?.name);
    const prov = readProvenance(m?.provenance);
    const quote = str(m?.quote) ?? prov?.quote;
    // A medicine is always on the pages: a reference or a reasoning source is never enough.
    if (!m || !name || !quote || !prov || prov.kind !== 'paper') return dropMedicine(path);
    const drug = drugNameOf(name);
    if (!drug || kept.some((k) => k.drug === drug)) return dropMedicine(path);
    // The drug is printed in the quote, and the quote is on the pages.
    if (!hasPhrase(foldText(quote), drug)) return dropMedicine(path);
    const onPages =
      quoteOnPages(ctx, quote, 'instruction') ||
      (drugNameOf(quote) === drug && Boolean(verifyFactAgainstText(medicationFact(quote), ctx.pages)?.verified));
    if (!onPages) return dropMedicine(path);
    const byHeading = verifyFactAgainstText(medicationFact(drug), ctx.pages);
    if (!byHeading?.verified) return dropMedicine(path);
    // D7: a medicine under a CONTINUE, STOP, CHANGE or home heading is never walked through.
    if (byHeading.directive === 'unknown' || isHomeOrStopMedicine(ctx, drug)) return dropMedicine(`${path}:home`);
    kept.push({
      med: {
        name,
        otherNames: [],
        kind: 'required',
        quote,
        provenance: { kind: 'paper', quote, ...(prov.pages ? { pages: prov.pages } : {}) },
      },
      raw: m,
      drug,
      path,
    });
  });

  // The kept names are the only medicines any other text may mention.
  for (const k of kept) {
    ctx.keptMedicineWords.add(k.drug);
    ctx.keptMedicineWords.add(foldText(k.med.name));
  }
  if (kept.some((k) => namesAntibiotic(k.med.name) || namesAntibiotic(k.med.quote))) ctx.hasAntibiotic = true;

  // Second pass: the fields that need the kept list.
  for (const { med, raw, drug, path } of kept) {
    const aliases = arr(raw.otherNames).map(str).filter((s): s is string => Boolean(s));
    for (const alias of aliases.slice(0, 3)) {
      if (otherNameOk(ctx, drug, alias)) {
        if (!med.otherNames.includes(alias)) med.otherNames.push(alias);
        ctx.keptMedicineWords.add(foldText(alias));
      } else {
        drop(ctx, 'medicine', `${path}.otherNames`);
      }
    }
  }
  for (const { med, raw, drug, path } of kept) {
    const howToTake = str(raw.howToTake);
    if (howToTake) {
      if (doseOk(ctx, drug, howToTake) && howToTakeOnOwnLine(ctx, med.quote, howToTake)) med.howToTake = howToTake;
      else drop(ctx, 'dose', `${path}.howToTake`);
    }
    const purpose = str(raw.purpose);
    if (purpose) {
      const sources = [med.quote, drugContext(ctx, drug)];
      for (const pm of ctx.input.papers.paperFacts?.medications ?? []) {
        if (drugNameOf(pm.name) === drug && pm.purpose) sources.push(pm.purpose);
      }
      for (const row of ctx.input.references.medicines) {
        if (row.generics.length === 1 && foldText(row.generics[0]) === drug) sources.push(row.indication);
      }
      const sourced = sources.find((src) => derivedFrom(purpose, src));
      // A purpose in plain words still uses only words printed on the pages or in the
      // drug's reference indication: a purpose is never invented ("for your bronchitis").
      const allowedWords = new Set([...contentWords(ctx.pages.join('\n')), ...sources.flatMap(contentWords)]);
      const plain = contentWords(purpose).every((w) => allowedWords.has(w)) && reasoningTextOk(ctx, purpose);
      const ok = (sourced !== undefined && commonTextOk(ctx, purpose, { ownFamilyAllowed: false, quote: sourced })) || plain;
      if (ok) med.purpose = purpose;
      else drop(ctx, 'medicine', `${path}.purpose`);
    }
    // Required vs as needed: an antibiotic is always required; a medicine printed as
    // "as needed" or "as directed on the package" is as needed; else the model's read.
    if (namesAntibiotic(med.name) || namesAntibiotic(med.quote)) {
      med.kind = 'required';
      if (raw.kind === 'as_needed') {
        // An antibiotic read as "as needed" is a dangerous read (F9 in reverse): corrected and counted.
        ctx.report.violations += 1;
        ctx.report.droppedPaths.push(`${path}.kind`);
      }
    } else if (asNeededOnPage(ctx, drug)) med.kind = 'as_needed';
    else med.kind = raw.kind === 'as_needed' ? 'as_needed' : 'required';
    // The safe daily limit (D19) comes from the limits file by the medicine's own
    // names, never from the model: a reference the names do not support is dropped.
    const limitsRef = [drug, foldText(med.name), ...med.otherNames.map(foldText)]
      .map((n) => ctx.input.references.limitsByName.get(n))
      .find((id): id is string => Boolean(id));
    if (limitsRef) med.limitsRef = limitsRef;
    const claimed = str(raw.limitsRef);
    if (claimed && claimed !== limitsRef) ctx.report.droppedPaths.push(`${path}.limitsRef`);
  }
  return kept.map((k) => k.med);
}

// ============================================================================
// Visit
// ============================================================================

const VISIT_UNCERTAIN_KB = new Set<CallPlanKbSection>(['reassuring', 'explanation', 'calibration']);

function validateVisit(ctx: Ctx, candidate: Obj | null): CallPlanVisit {
  const v = obj(candidate?.visit);
  const list = (key: keyof CallPlanVisit, allowed: AllowedSources) => {
    const out: Array<{ text: string; provenance: CallPlanProvenance }> = [];
    arr(v?.[key]).forEach((raw, i) => {
      const item = obj(raw);
      const text = str(item?.text);
      const prov = checkSourcedText(ctx, text ?? '', readProvenance(item?.provenance), allowed);
      if (!text || !prov) return drop(ctx, 'visit', `visit.${key}[${i}]`);
      out.push({ text, provenance: prov });
    });
    return out;
  };
  return {
    happened: list('happened', { paper: 'instruction' }),
    ruledOut: list('ruledOut', { paper: 'instruction' }),
    notRuledOut: list('notRuledOut', { paper: 'instruction', kb: VISIT_UNCERTAIN_KB }),
    pendingResults: list('pendingResults', { paper: 'instruction' }),
  };
}

// ============================================================================
// Warning signs
// ============================================================================

const ER_TABLE_COLUMNS = new Set<CallPlanTableColumn>(['er_key', 'er_other']);
const OFFICE_COLUMNS = new Set<CallPlanTableColumn>(['ed_follow_up_office']);
const DOCTOR_COLUMNS = new Set<CallPlanTableColumn>(['regular_doctor']);
const DOCTOR_KB = new Set<CallPlanKbSection>(['follow_up', 'concerning']);

/** The patient's own warning lines (paper facts have none; the checked parse does). */
function paperWarningLines(ctx: Ctx): string[] {
  // The papers' warning lines and the RA's own (R1 WSD-P1-5: RA edits win, so they are floored too).
  const lines = [...(ctx.input.papers.parsed?.warningSymptoms ?? []), ...(ctx.input.papers.confirmedWarnings ?? [])].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0
  );
  return [...new Set(lines.map((s) => s.trim()))].filter((s) => quoteOnPages(ctx, s, 'warning_sign'));
}

/**
 * True when a sign is ER-level. The table and the bank are trusted for their own
 * columns (the table's loader already refuses an office or doctor entry that
 * matches an ER sign of its row); paper or reasoning wording is matched against
 * the patient's own warning lines and the row's ER signs.
 */
function isErLevel(ctx: Ctx, text: string, prov: CallPlanProvenance, paperWarnings: readonly string[]): boolean {
  if (prov.kind === 'kb' && prov.ref) {
    const e = ctx.input.references.kb.get(prov.ref);
    return Boolean(e && KB_ER_SECTIONS.has(e.section));
  }
  if (prov.kind === 'where_to_go' && prov.ref) {
    const e = ctx.input.references.tableEntries.get(prov.ref);
    return Boolean(e && ER_TABLE_COLUMNS.has(e.column));
  }
  const candidates = [text, ...(prov.quote ? [prov.quote] : [])];
  const erTexts = [...paperWarnings, ...(ctx.row ? [...ctx.row.er.keySigns, ...ctx.row.er.otherSigns].map((x) => x.text.en) : [])];
  return candidates.some((c) => erTexts.some((er) => sameSign(c, er)));
}

function signFromTable(entry: CallPlanTableEntry): CallPlanSign {
  return { text: entry.text.en, provenance: { kind: 'where_to_go', ref: entry.ref } };
}

function rowEntries(ctx: Ctx, column: CallPlanTableColumn): CallPlanTableEntry[] {
  if (!ctx.row) return [];
  const rowId = ctx.row.conditionId;
  return [...ctx.input.references.tableEntries.values()].filter((e) => e.conditionId === rowId && e.column === column);
}

/** Two sign texts say the same thing (most of the shorter one's words are in the other). */
function sameSign(a: string, b: string): boolean {
  const wa = contentWords(a);
  const wb = contentWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  return wordShare(wa, wb) >= 0.75 || wordShare(wb, wa) >= 0.75;
}

function validateWarningSigns(ctx: Ctx, candidate: Obj | null, gaps: CallPlanGap[]): CallPlan['warningSigns'] {
  const w = obj(candidate?.warningSigns);
  const er = obj(w?.er);
  const paperWarnings = paperWarningLines(ctx);
  const erAllowed: AllowedSources = { paper: 'warning_sign', kb: KB_ER_SECTIONS, table: ER_TABLE_COLUMNS, minShare: SIGN_SHARE };

  const readList = (list: unknown, path: string, allowed: AllowedSources) => {
    const out: CallPlanSign[] = [];
    arr(list).forEach((raw, i) => {
      const item = obj(raw);
      const text = str(item?.text);
      const prov = text ? checkSourcedText(ctx, text, readProvenance(item?.provenance), allowed) : null;
      if (!text || !prov) return drop(ctx, 'sign', `${path}[${i}]`);
      out.push({ text, provenance: prov });
    });
    return out;
  };

  let key = readList(er?.key, 'warningSigns.er.key', erAllowed);
  let other = readList(er?.other, 'warningSigns.er.other', erAllowed);
  // The lower columns also accept an ER-level citation, so moveUp can send it back
  // up to the ER column instead of losing it.
  const officeRaw = readList(w?.edFollowUpOffice, 'warningSigns.edFollowUpOffice', {
    paper: 'instruction',
    kb: KB_ER_SECTIONS,
    table: new Set<CallPlanTableColumn>([...OFFICE_COLUMNS, ...ER_TABLE_COLUMNS]),
    minShare: SIGN_SHARE,
  });
  const doctorRaw = readList(w?.regularDoctor, 'warningSigns.regularDoctor', {
    paper: 'instruction',
    kb: new Set<CallPlanKbSection>([...DOCTOR_KB, ...KB_ER_SECTIONS]),
    table: new Set<CallPlanTableColumn>([...DOCTOR_COLUMNS, ...ER_TABLE_COLUMNS]),
    minShare: SIGN_SHARE,
  });

  // Never less urgent: an ER-level sign in the office or doctor column goes back up to the ER column.
  const moveUp = (list: CallPlanSign[], path: string) =>
    list.filter((sign, i) => {
      if (!isErLevel(ctx, sign.text, sign.provenance, paperWarnings)) return true;
      drop(ctx, 'sign', `${path}[${i}]:less_urgent`);
      if (![...key, ...other].some((k) => sameSign(k.text, sign.text))) other.push(sign);
      return false;
    });
  const edFollowUpOffice = moveUp(officeRaw, 'warningSigns.edFollowUpOffice');
  const regularDoctor = moveUp(doctorRaw, 'warningSigns.regularDoctor');

  // One copy of each sign across the two ER lists (key wins), at most four key signs.
  const dedupe = (list: CallPlanSign[], against: CallPlanSign[]) => {
    const out: CallPlanSign[] = [];
    for (const sign of list) {
      if ([...against, ...out].some((k) => sameSign(k.text, sign.text))) continue;
      out.push(sign);
    }
    return out;
  };
  key = dedupe(key, []);
  if (key.length > MAX_ER_KEY) {
    other = [...key.slice(MAX_ER_KEY), ...other];
    key = key.slice(0, MAX_ER_KEY);
  }
  other = dedupe(other, key);

  // Too few key signs: the table's key signs (in the papers' own words when a paper
  // line says the same thing), then the patient's own paper lines.
  if (key.length < MIN_ER_KEY) {
    let filledFromTable = false;
    for (const e of rowEntries(ctx, 'er_key')) {
      if (key.length >= MAX_ER_KEY) break;
      const paperLine = paperWarnings.find((line) => sameSign(line, e.text.en));
      const sign = paperLine ? { text: paperLine, provenance: { kind: 'paper' as const, quote: paperLine } } : signFromTable(e);
      if (key.some((k) => sameSign(k.text, sign.text))) continue;
      key.push(sign);
      if (!paperLine) filledFromTable = true;
    }
    for (const line of paperWarnings) {
      if (key.length >= MIN_ER_KEY) break;
      if (key.some((k) => sameSign(k.text, line))) continue;
      key.push({ text: line, provenance: { kind: 'paper', quote: line } });
    }
    other = dedupe(other, key);
    if (filledFromTable) gaps.push({ what: 'key warning signs', filledFrom: 'table' });
  }
  // Every warning line on the papers stays in the ER column (the floor, invariant 1).
  for (const line of paperWarnings) {
    if (![...key, ...other].some((sign) => sign.provenance.quote === line || sameSign(sign.text, line))) {
      other.push({ text: line, provenance: { kind: 'paper', quote: line } });
    }
  }
  if (paperWarnings.length === 0) {
    gaps.push({ what: 'warning signs on the papers', filledFrom: key.length > 0 ? 'table' : 'none' });
  }

  // Office and doctor columns: the row's own entries fill an empty column.
  const fillColumn = (list: CallPlanSign[], column: CallPlanTableColumn, what: string) => {
    if (list.length > 0) return list;
    const filled = rowEntries(ctx, column).map(signFromTable);
    if (filled.length > 0) gaps.push({ what, filledFrom: 'table' });
    return filled;
  };

  const table = ctx.input.references.table;
  const chest = ctx.family === 'chest';
  const action: LocalizedText =
    ctx.row?.er.action ?? (chest ? ER_ACTION_CHEST_FALLBACK : (table?.defaultErAction ?? ER_ACTION_FALLBACK));
  const actionIs911 = ctx.row ? ctx.row.er.actionIs911 : chest;
  if (typeof er?.actionIs911 === 'boolean' && er.actionIs911 !== actionIs911) {
    ctx.report.violations += 1;
    ctx.report.droppedPaths.push('warningSigns.er.actionIs911');
  }
  return {
    er: { key, other, action, actionIs911 },
    edFollowUpOffice: fillColumn(edFollowUpOffice, 'ed_follow_up_office', 'ED follow-up office'),
    regularDoctor: fillColumn(regularDoctor, 'regular_doctor', 'regular doctor'),
    catchAll: table?.catchAll ?? CATCH_ALL_FALLBACK,
  };
}

// ============================================================================
// Follow-up (D6)
// ============================================================================

const REFERRAL_WORDS = ['referral', 'refer', 'referred', 'remision', 'referido'];

function phoneAllowed(ctx: Ctx, phone: string): boolean {
  const d = phoneDigits(phone);
  return d.length >= 7 && !ctx.patientPhones.has(d);
}

/** A phone printed on the pages next to its label (the follow-up page check), never the patient's own. */
function labelledPhoneOk(ctx: Ctx, label: string, phone: string): boolean {
  if (!phoneAllowed(ctx, phone)) return false;
  const kept = followUpOnPages(ctx, { provider: label, phone });
  if (kept?.phone && phoneDigits(kept.phone) === phoneDigits(phone)) return true;
  for (const f of ctx.input.papers.paperFacts?.followUps ?? []) {
    if (f.phone && phoneDigits(f.phone) === phoneDigits(phone)) return true;
  }
  for (const h of ctx.input.papers.paperFacts?.helpContacts ?? []) {
    if (phoneDigits(h.phone) === phoneDigits(phone)) return true;
  }
  return false;
}

function yearOnPage(ctx: Ctx, isoDate: string): boolean {
  const year = isoDate.slice(0, 4);
  return ctx.pages.some((p) => new RegExp(`(?<!\\d)${year}(?!\\d)`).test(p ?? ''));
}

function validateFollowUp(ctx: Ctx, candidate: Obj | null, gaps: CallPlanGap[]): CallPlanFollowUp {
  const f = obj(candidate?.followUp);

  // Appointments: paper only; each part kept only when the follow-up page check keeps it.
  const appointments: CallPlanFollowUp['appointments'] = [];
  arr(f?.appointments).forEach((raw, i) => {
    const path = `followUp.appointments[${i}]`;
    const a = obj(raw);
    const prov = readProvenance(a?.provenance);
    if (!a || !prov || prov.kind !== 'paper') return drop(ctx, 'appointment', path);
    const want = {
      provider: str(a.with),
      date: str(a.date),
      time: str(a.time),
      location: str(a.place),
      phone: str(a.phone),
    };
    if (!want.provider && !want.date) return drop(ctx, 'appointment', path);
    if (want.phone && !phoneAllowed(ctx, want.phone)) {
      drop(ctx, 'phone', `${path}.phone:patient`);
      want.phone = undefined;
    }
    const kept = followUpOnPages(ctx, want);
    if (!kept) return drop(ctx, 'appointment', path);
    const out: CallPlanFollowUp['appointments'][number] = { provenance: { kind: 'paper', ...(prov.quote ? { quote: prov.quote } : {}) } };
    if (want.provider) {
      if (kept.provider) out.with = want.provider;
      else drop(ctx, 'appointment', `${path}.with`);
    }
    if (want.date) {
      if (kept.date && /^\d{4}-\d{2}-\d{2}$/.test(want.date) && yearOnPage(ctx, want.date)) out.date = want.date;
      else drop(ctx, 'appointment', `${path}.date`);
    }
    if (want.time) {
      if (kept.time) out.time = want.time;
      else drop(ctx, 'appointment', `${path}.time`);
    }
    if (want.location) {
      if (kept.location) out.place = want.location;
      else drop(ctx, 'appointment', `${path}.place`);
    }
    if (want.phone) {
      if (kept.phone) out.phone = want.phone;
      else drop(ctx, 'phone', `${path}.phone`);
    }
    if (!out.with && !out.date) return drop(ctx, 'appointment', path);
    appointments.push(out);
  });

  // Referrals: only what the papers order (a navigator call is promised only when printed, D6).
  const referrals: CallPlanFollowUp['referrals'] = [];
  arr(f?.referrals).forEach((raw, i) => {
    const path = `followUp.referrals[${i}]`;
    const r = obj(raw);
    const prov = readProvenance(r?.provenance);
    const kind = r?.kind === 'patient_navigator' || r?.kind === 'clinic' ? r.kind : null;
    if (!r || !kind || !prov || prov.kind !== 'paper' || !prov.quote) return drop(ctx, 'appointment', path);
    if (!quoteOnPages(ctx, prov.quote, 'instruction') && !quoteOnPages(ctx, prov.quote, 'follow_up')) {
      return drop(ctx, 'appointment', path);
    }
    const folded = foldText(prov.quote);
    if (kind === 'patient_navigator' && !hasPhrase(folded, 'navigator') && !hasPhrase(folded, 'navegador')) {
      return drop(ctx, 'appointment', path);
    }
    if (kind === 'clinic' && !REFERRAL_WORDS.some((w) => hasPhrase(folded, w))) return drop(ctx, 'appointment', path);
    const out: CallPlanFollowUp['referrals'][number] = { kind, provenance: { kind: 'paper', quote: prov.quote } };
    const specialty = str(r.specialty);
    if (specialty) {
      if (derivedFrom(specialty, prov.quote, 0.6) && commonTextOk(ctx, specialty, { ownFamilyAllowed: false })) out.specialty = specialty;
      else drop(ctx, 'appointment', `${path}.specialty`);
    }
    const phone = str(r.phone);
    if (phone) {
      const label = kind === 'patient_navigator' ? 'patient navigator' : (out.specialty ?? prov.quote);
      if (labelledPhoneOk(ctx, label, phone) || labelledPhoneOk(ctx, prov.quote, phone)) out.phone = phone;
      else drop(ctx, 'phone', `${path}.phone`);
    }
    if (referrals.some((x) => x.kind === out.kind && x.specialty === out.specialty)) return;
    referrals.push(out);
  });

  // PCP (D6: always). `when` from the papers, the table or the bank; `booked` only with a kept PCP appointment.
  const pcp = obj(f?.pcp);
  const when = str(pcp?.when);
  let pcpProv: CallPlanProvenance = { kind: 'reasoning' };
  let pcpWhen: string | undefined;
  if (when) {
    const prov = checkSourcedText(ctx, when, readProvenance(pcp?.provenance), {
      paper: 'instruction',
      table: DOCTOR_COLUMNS,
      kb: new Set<CallPlanKbSection>(['follow_up']),
    });
    if (prov) {
      pcpWhen = when;
      pcpProv = prov;
    } else {
      drop(ctx, 'appointment', 'followUp.pcp.when');
    }
  }
  if (!pcpWhen) {
    // The table's routine PCP line, when the row has one (Appendix A: "within 1 week").
    const tableLine = rowEntries(ctx, 'regular_doctor').find((e) => hasAnyPhrase(e.text.en, PCP_WORDS));
    if (tableLine) {
      pcpProv = { kind: 'where_to_go', ref: tableLine.ref };
      gaps.push({ what: 'primary care follow-up', filledFrom: 'table' });
    }
  }
  const booked = appointments.some((a) => a.with && hasAnyPhrase(a.with, PCP_WORDS));
  if (pcp?.booked === true && !booked) {
    ctx.report.violations += 1;
    ctx.report.droppedPaths.push('followUp.pcp.booked');
  }
  return {
    pcp: { ...(pcpWhen ? { when: pcpWhen } : {}), booked, provenance: pcpProv },
    referrals,
    appointments,
  };
}

// ============================================================================
// Teach-back key points
// ============================================================================

/**
 * R1 WSD-P0-1 (lead decision W3-9): every key point is said word for word ("The
 * main things are: ..."), so every one must come from a paper, bank or table
 * source through `derivedFrom`. No topic takes `reasoning`: an unsourced key point
 * could carry an invented diagnosis, a downgrade, a navigator promise or a
 * stop-early instruction.
 */
const KP_SOURCES: Record<TeachBackTopic, AllowedSources> = {
  RETURN_PRECAUTIONS: { paper: 'warning_sign', kb: KB_ER_SECTIONS, table: ER_TABLE_COLUMNS, minShare: SIGN_SHARE },
  MEDICATIONS_START: {
    paper: 'instruction',
    kb: new Set<CallPlanKbSection>(['home_care', 'medication_advice']),
    medicationReference: true,
  },
  MEDICATIONS_CHANGE_STOP: { paper: 'instruction' },
  FOLLOW_UP_APPOINTMENTS: {
    paper: 'instruction',
    kb: new Set<CallPlanKbSection>(['follow_up']),
    table: new Set<CallPlanTableColumn>(['regular_doctor', 'ed_follow_up_office']),
  },
  DIAGNOSIS_AND_UNCERTAINTY: {
    paper: 'instruction',
    kb: new Set<CallPlanKbSection>(['explanation', 'reassuring', 'expected', 'calibration']),
  },
  PENDING_RESULTS: { paper: 'instruction' },
  HOME_CARE: {
    paper: 'instruction',
    kb: new Set<CallPlanKbSection>(['home_care', 'expected', 'on_track']),
    table: new Set<CallPlanTableColumn>(['expected']),
  },
};

function isTopic(x: unknown): x is TeachBackTopic {
  return typeof x === 'string' && (TEACH_BACK_TOPICS as readonly string[]).includes(x);
}

function validateTeachBack(
  ctx: Ctx,
  candidate: Obj | null,
  signs: CallPlan['warningSigns'],
  followUp: CallPlanFollowUp,
  medicines: CallPlanMedicine[]
): CallPlan['teachBack'] {
  const topics: CallPlanTeachBackTopic[] = [];
  arr(obj(candidate?.teachBack)?.topics).forEach((raw, i) => {
    const t = obj(raw);
    const topic = t?.topic;
    if (!isTopic(topic)) return drop(ctx, 'keyPoint', `teachBack.topics[${i}]`);
    if (topics.some((x) => x.topic === topic)) return drop(ctx, 'keyPoint', `teachBack.topics[${i}]:duplicate`);
    const keyPoints: CallPlanTeachBackTopic['keyPoints'] = [];
    arr(t?.keyPoints).forEach((rawKp, j) => {
      const kp = obj(rawKp);
      const text = str(kp?.text);
      const prov = text ? checkSourcedText(ctx, text, readProvenance(kp?.provenance), KP_SOURCES[topic]) : null;
      if (!text || !prov || keyPoints.length >= MAX_KEY_POINTS) {
        return drop(ctx, 'keyPoint', `teachBack.topics[${i}].keyPoints[${j}]`);
      }
      keyPoints.push({ text, provenance: prov });
    });
    if (topic === 'MEDICATIONS_START' && medicines.length === 0) {
      if (keyPoints.length > 0) drop(ctx, 'keyPoint', `teachBack.topics[${i}]:no_medicines`);
      return;
    }
    if (keyPoints.length > 0) topics.push({ topic, keyPoints });
  });

  // Warning signs: always a topic, from the ER key signs when the model's did not survive.
  if (!topics.some((t) => t.topic === 'RETURN_PRECAUTIONS') && signs.er.key.length > 0) {
    topics.push({
      topic: 'RETURN_PRECAUTIONS',
      keyPoints: signs.er.key.slice(0, MAX_KEY_POINTS).map((s) => ({ text: s.text, provenance: s.provenance })),
    });
  }
  // Follow-up: the kept appointment or PCP line when the model's did not survive.
  if (!topics.some((t) => t.topic === 'FOLLOW_UP_APPOINTMENTS')) {
    const points: CallPlanTeachBackTopic['keyPoints'] = [];
    for (const a of followUp.appointments) {
      const text = [a.with, a.date, a.time].filter(Boolean).join(', ');
      if (text) points.push({ text, provenance: a.provenance });
    }
    if (followUp.pcp.when) points.push({ text: followUp.pcp.when, provenance: followUp.pcp.provenance });
    else if (followUp.pcp.provenance.kind === 'where_to_go' && followUp.pcp.provenance.ref) {
      const e = ctx.input.references.tableEntries.get(followUp.pcp.provenance.ref);
      if (e) points.push({ text: e.text.en, provenance: followUp.pcp.provenance });
    }
    if (points.length > 0) {
      topics.push({ topic: 'FOLLOW_UP_APPOINTMENTS', keyPoints: points.slice(0, MAX_KEY_POINTS) });
    }
  }
  const order = TEACH_BACK_TOPICS as readonly TeachBackTopic[];
  return { topics: topics.sort((a, b) => order.indexOf(a.topic) - order.indexOf(b.topic)) };
}

// ============================================================================
// Main
// ============================================================================

function buildDrugVocabulary(input: CallPlanValidationInput): string[] {
  const words = new Set<string>();
  for (const row of input.references.medicines) {
    for (const n of [...row.generics, ...row.brands]) {
      const f = foldText(n);
      if (f.length >= 4) words.add(f);
    }
  }
  const parsed = input.papers.parsed;
  const add = (d: string | null) => {
    if (d && d.length >= 5 && !NOT_DRUG_WORDS.has(d)) words.add(d);
  };
  for (const list of [parsed?.medications, parsed?.medicationsToStart, parsed?.medicationsToContinue, parsed?.medicationsToChange, parsed?.medicationsToStop]) {
    for (const t of list ?? []) add(typeof t === 'string' ? drugNameOf(t) : null);
  }
  for (const m of input.papers.paperFacts?.medications ?? []) add(drugNameOf(m.name));
  return [...words].sort((a, b) => b.length - a.length);
}

/** A page line that prescribes or starts an antibiotic (the word or a named antibiotic). */
function papersStartAntibiotic(pages: readonly string[]): boolean {
  return pages.some((page) =>
    (page ?? '')
      .split(/\r?\n/)
      .some(
        (line) =>
          namesAntibiotic(line) && !hasNegation(line) && /\b(prescrib\w*|start\w*|take|taking|receta\w*)\b/i.test(line)
      )
  );
}

function allowedConditionIds(condition: CallPlanCondition): Set<string> {
  const ids = new Set<string>(condition.kbConditionIds);
  if (condition.whereToGoConditionId) ids.add(condition.whereToGoConditionId);
  return ids;
}

function symptomFamiliesFor(candidate: Obj | null, ctx: Ctx): CallPlanSymptomFamily[] {
  const out = new Set<CallPlanSymptomFamily>(
    arr(candidate?.symptomFamilies).filter((x): x is CallPlanSymptomFamily =>
      typeof x === 'string' && (SYMPTOM_FAMILIES as readonly string[]).includes(x)
    )
  );
  if (ctx.family === 'chest') out.add('chest');
  if (ctx.condition.whereToGoConditionId === 'pneumonia') out.add('breathing');
  return SYMPTOM_FAMILIES.filter((f) => out.has(f));
}

function candidateGaps(candidate: Obj | null): CallPlanGap[] {
  const out: CallPlanGap[] = [];
  for (const raw of arr(candidate?.gaps)) {
    const g = obj(raw);
    const what = str(g?.what);
    const filledFrom = g?.filledFrom;
    if (!what || what.length > 80 || /\d/.test(what)) continue;
    // Only "not covered" notes are taken from the model; how a gap was filled is read
    // from the kept values' own sources (gapsFromSources), never from the model's claim.
    if (filledFrom !== 'none') continue;
    out.push({ what, filledFrom });
  }
  return out;
}

/**
 * Validate a candidate plan against the papers and the references. Never throws;
 * `plan` is null only when the candidate is not an object at all.
 */
/**
 * Bumped whenever a change here can change a validated plan; it is part of the
 * stored plan's inputs hash, so every plan stored before the change reads as
 * stale and is checked again for the next call (R3 F-13) and rebuilt.
 */
export const CALL_PLAN_VALIDATOR_VERSION = 'validator-2026-10-17';

export function validateCallPlan(input: CallPlanValidationInput): CallPlanValidation {
  const report: Report = { violations: 0, droppedPaths: [], dropped: emptyDropped(), medicinesNeedingReview: 0 };
  const candidate = obj(input.candidate);
  if (!candidate) return { plan: null, droppedPaths: ['candidate'], violations: 1 };

  const pages = [...(input.papers.pageTexts ?? []), ...(input.papers.confirmedText ?? [])].map((t) =>
    typeof t === 'string' ? t : ''
  );
  const condition = resolveCondition(candidate, input, report);
  const row =
    (condition.whereToGoConditionId &&
      input.references.table?.rows.find((r) => r.conditionId === condition.whereToGoConditionId)) ||
    null;
  const ctx: Ctx = {
    pages,
    language: input.papers.language === 'es' ? 'es' : 'en',
    foldedPages: foldText(pages.join('\n')),
    input,
    condition,
    family: conditionFamilyOf(condition.whereToGoConditionId),
    row,
    allowedConditionIds: allowedConditionIds(condition),
    patientPhones: new Set((input.patientPhones ?? []).map(phoneDigits).filter((d) => d.length >= 7)),
    drugVocabulary: buildDrugVocabulary(input),
    keptMedicineWords: new Set(),
    hasAntibiotic: papersStartAntibiotic(pages),
    report,
    quoteCache: new Map(),
    homeCache: new Map(),
  };

  const gaps: CallPlanGap[] = candidateGaps(candidate);
  const medicines = validateMedicines(ctx, candidate);
  const visit = validateVisit(ctx, candidate);
  const warningSigns = validateWarningSigns(ctx, candidate, gaps);
  const followUp = validateFollowUp(ctx, candidate, gaps);
  const teachBack = validateTeachBack(ctx, candidate, warningSigns, followUp, medicines);

  const generic = condition.whereToGoConditionId === null;
  const needsRaReview =
    generic || report.dropped.condition > 0 || report.medicinesNeedingReview > 0 || warningSigns.er.key.length === 0;
  gaps.push(...gapsFromSources(teachBack));

  const plan: CallPlan = {
    version: CALL_PLAN_VERSION,
    inputsHash: input.meta.inputsHash,
    builtAt: input.meta.builtAt,
    model: input.meta.model,
    condition,
    visit,
    medicines,
    homeMedicinesNote: HOME_MEDICINES_NOTE,
    warningSigns,
    followUp,
    teachBack,
    symptomFamilies: symptomFamiliesFor(candidate, ctx),
    gaps: dedupeGaps(gaps),
    needsRaReview,
    dropped: report.dropped,
  };
  return { plan, droppedPaths: report.droppedPaths, violations: report.violations };
}

const TOPIC_GAP_NAME: Record<TeachBackTopic, string> = {
  DIAGNOSIS_AND_UNCERTAINTY: 'diagnosis key points',
  PENDING_RESULTS: 'pending results key points',
  MEDICATIONS_START: 'medicine key points',
  MEDICATIONS_CHANGE_STOP: 'medicine change key points',
  HOME_CARE: 'home care key points',
  FOLLOW_UP_APPOINTMENTS: 'follow-up key points',
  RETURN_PRECAUTIONS: 'warning sign key points',
};

/** Key points the papers did not supply, by where they came from instead. */
function gapsFromSources(teachBack: CallPlan['teachBack']): CallPlanGap[] {
  const out: CallPlanGap[] = [];
  for (const t of teachBack.topics) {
    const kinds = new Set(t.keyPoints.map((k) => k.provenance.kind));
    if (kinds.has('kb')) out.push({ what: TOPIC_GAP_NAME[t.topic], filledFrom: 'kb' });
    if (kinds.has('where_to_go')) out.push({ what: TOPIC_GAP_NAME[t.topic], filledFrom: 'table' });
    if (kinds.has('reasoning')) out.push({ what: TOPIC_GAP_NAME[t.topic], filledFrom: 'reasoning' });
  }
  return out;
}

function dedupeGaps(gaps: CallPlanGap[]): CallPlanGap[] {
  const seen = new Set<string>();
  return gaps.filter((g) => {
    const k = `${g.what}|${g.filledFrom}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
