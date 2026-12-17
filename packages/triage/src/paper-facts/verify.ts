/**
 * Paper facts: the page check (PLAN section 3.4). Pure: no I/O, no clock, no
 * env reads, never logs. Owner: Agent A.
 *
 * Builds the output field by field from the page text and never spreads model
 * output. A value is kept only when the pages show it by the rules below; every
 * value that is dropped is counted in `leftOut` (counts only, never the value).
 *
 * - Lines that isSuspiciousLine flags are removed from the pages before any
 *   matching, so they are never evidence (rule 1). The page reader's own
 *   "Schedule:" lines are evidence for schedule slots only.
 * - Word and phrase checks fold both sides with foldText and match whole words
 *   with hasPhrase (text-match.ts). A text value must appear as ONE contiguous
 *   phrase in its window or block, compared on the normalizeForMatch form, so
 *   reordered page words never pass. Character distances are measured on the
 *   normalizeForMatch form of the page.
 * - Phones are read from the original lines by the scan's phone-on-page rule
 *   (phoneOnPage / printedPhones in enrollment-scan/verify.ts). A phone value
 *   that holds a letter is refused, and a kept phone is stored as printed on
 *   the page, never as the model wrote it. A strength is stored as printed on
 *   its row.
 * - A phone the trap rules catch (rule 9) is stored nowhere and counted only in
 *   `leftOut.trapPhone`.
 */
import { isSuspiciousLine, normalizeForMatch } from '../discharge-photos/facts';
import { readDates } from '../enrollment-scan/demographics';
import { foldText, hasPhrase } from '../enrollment-scan/text-match';
import { isPatientOwnPhone, phoneOnPage, printedPhones } from '../enrollment-scan/verify';
import {
  PAPER_FACTS_LIMITS,
  PAPER_FACTS_VERSION,
  PAPER_SCHEDULE_SLOTS,
  emptyPaperFactsLeftOut,
  type DischargePaperFacts,
  type PaperFactsLeftOutKey,
  type PaperFollowUp,
  type PaperHelpContact,
  type PaperHelpPurpose,
  type PaperMedication,
  type PaperMedicationAction,
  type PaperOtherContact,
  type PaperPharmacy,
  type PaperScheduleSlot,
} from './types';

export interface VerifyPaperFactsOptions {
  readAt: string;
  source: 'enrollment_scan' | 'upload';
  /** The patient's own phone numbers: a paper phone equal to one is a trap phone. */
  patientPhones?: string[];
}

// ============================================================================
// Small exported helpers (the scan extract step, edits.ts, attach and the upload route use them)
// ============================================================================

const SCHEDULE_LINE_RE = /^\s*schedule\s*:/i;

/**
 * The text without every line that starts with "Schedule:" (the page reader's
 * added grid line, PLAN section 3.3). The existing parse, the demographics
 * call and the scan's page check read pages through this; only the paper-facts
 * pass and verifyPaperFacts see those lines.
 */
export function stripScheduleLines(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return typeof text === 'string' ? text : '';
  const lines = text.split('\n');
  const kept = lines.filter((line) => !SCHEDULE_LINE_RE.test(line));
  return kept.length === lines.length ? text : kept.join('\n');
}

/** The 10 digits of a US phone (a leading 1 dropped from 11), or null. */
export function phoneKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.length === 10 ? digits : null;
}

/** Unit and dose-form words: a strength holds only these and numbers; an other name is never only these. */
const STRENGTH_WORDS = new Set([
  'mg', 'mcg', 'g', 'gm', 'ml', 'meq', 'unit', 'units', 'iu', 'tablet', 'tablets', 'tab', 'tabs', 'capsule',
  'capsules', 'cap', 'caps', 'er', 'xr', 'xl', 'sr', 'cr', 'dr', 'la', 'ec', 'odt', 'hcl', 'oral', 'solution',
  'suspension', 'injection', 'patch', 'cream', 'ointment', 'inhaler', 'spray', 'chewable', 'extended', 'delayed',
  'release', 'hr',
]);

/** Unit words: a row's strength must carry one ("25 MG", "25mg", "100 unit/mL", "0.1%"). */
const UNIT_WORDS = new Set(['mg', 'mcg', 'g', 'ml', 'meq', 'unit', 'units', 'iu']);

function textHasUnit(raw: string): boolean {
  if (raw.includes('%')) return true;
  return foldText(normalizeForMatch(raw))
    .split(' ')
    .some((t) => UNIT_WORDS.has(t));
}

/**
 * True when a strength carries a unit word (mg, mcg, g, ml, meq, unit, units,
 * iu or %), case-insensitive, also attached to the number ("25mg") or after a
 * slash ("100 unit/mL"). The medicine database gather only takes such medicines.
 */
export function hasUnitWord(strength: string | undefined | null): boolean {
  return typeof strength === 'string' && textHasUnit(strength);
}

/**
 * A token shaped like a phone (555-0199, (718) 555-0199), a date (9/2/2026,
 * 2026-09-22) or an id of 6 or more digits (000000014): never part of a strength.
 */
function isIdLikeToken(raw: string): boolean {
  const t = raw.replace(/^[+(]+|[)]+$/g, '');
  if (/\d{6,}/.test(t)) return true;
  if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(t)) return true;
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(t)) return true;
  return /\d{3}[-.]\d{4}/.test(t) && t.replace(/\D/g, '').length >= 7;
}

/**
 * True when the name folds to nothing but unit or dose-form words and numbers
 * ("Tablet", "MG", "24 hr tablet"): such a word is never another name for a
 * medicine, and never matches a nurse's medicine line.
 */
export function isDoseFormName(name: string): boolean {
  const tokens = foldText(normalizeForMatch(name ?? '')).split(' ').filter(Boolean);
  return tokens.length === 0 || tokens.every((t) => /^\d+$/.test(t) || STRENGTH_WORDS.has(t));
}

// ============================================================================
// Pages
// ============================================================================

type FieldLabel = 'commonly' | 'signed' | 'last' | 'for' | 'schedule';

interface Line {
  page: number;
  /** Index in the page's kept lines. */
  index: number;
  text: string;
  /** foldText of the line ('' for a "Schedule:" line: it is evidence for slots only). */
  folded: string;
  /** normalizeForMatch of the line ('' for a "Schedule:" line). */
  norm: string;
  /** Offset of `norm` in the page's normalized text, and its end. */
  start: number;
  end: number;
  label: FieldLabel | null;
  /** True for the line that starts with "What changed". */
  whatChanged: boolean;
  /** foldText of a "Schedule:" line, '' for every other line. */
  schedule: string;
}

interface Page {
  page: number;
  lines: Line[];
  /** The kept lines' normalized forms joined with one space ("Schedule:" lines left out). */
  norm: string;
}

function fieldLabel(text: string): FieldLabel | null {
  const t = text.trim();
  if (/^commonly\s+known\s+as\b/i.test(t)) return 'commonly';
  if (/^signed\s+by\b/i.test(t)) return 'signed';
  if (/^last\s+time\s+this\s+was\s+given\b/i.test(t)) return 'last';
  if (/^for\s*:/i.test(t)) return 'for';
  if (SCHEDULE_LINE_RE.test(t)) return 'schedule';
  return null;
}

function buildPages(pageTexts: readonly string[]): Page[] {
  return (pageTexts ?? []).map((raw, i) => {
    const page = i + 1;
    const texts = (typeof raw === 'string' ? raw : '').split(/\r?\n/).filter((line) => !isSuspiciousLine(line));
    const lines: Line[] = [];
    const parts: string[] = [];
    let offset = 0;
    texts.forEach((text, index) => {
      const label = fieldLabel(text);
      const isSchedule = label === 'schedule';
      const norm = isSchedule ? '' : normalizeForMatch(text);
      lines.push({
        page,
        index,
        text,
        folded: isSchedule ? '' : foldText(text),
        norm,
        start: offset,
        end: offset + norm.length,
        label,
        whatChanged: /^\s*what\s+changed\b/i.test(text),
        schedule: isSchedule ? foldText(text) : '',
      });
      if (norm.length > 0) {
        parts.push(norm);
        offset += norm.length + 1;
      }
    });
    return { page, lines, norm: parts.join(' ') };
  });
}

/** The page text with every suspicious and "Schedule:" line removed (for the shared trap helper). */
function cleanTexts(pages: readonly Page[]): string[] {
  return pages.map((p) =>
    p.lines
      .filter((l) => l.label !== 'schedule')
      .map((l) => l.text)
      .join('\n')
  );
}

// ============================================================================
// Matching
// ============================================================================

const NUMBER_RE = /\d+(?:\.\d+)?/g;

function numbersOf(norm: string): string[] {
  return [...new Set(norm.match(NUMBER_RE) ?? [])];
}

/** True for the phrase or the phrase with an "s" added to its last word, as whole words. */
function hasListed(folded: string, phrase: string): boolean {
  return hasPhrase(folded, phrase) || hasPhrase(folded, `${phrase}s`);
}

function hasAnyListed(folded: string, phrases: readonly string[]): boolean {
  return phrases.some((p) => hasListed(folded, p));
}

/** Offsets of the normalized phrase in the normalized text, as whole words. */
function normOffsets(norm: string, phraseNorm: string): number[] {
  const out: number[] = [];
  if (!phraseNorm) return out;
  const hay = ` ${norm} `;
  const needle = ` ${phraseNorm} `;
  let at = hay.indexOf(needle);
  while (at >= 0) {
    out.push(at);
    at = hay.indexOf(needle, at + 1);
  }
  return out;
}

/** The value appears as one contiguous phrase in the normalized text (compared on normalizeForMatch). */
function phraseIn(value: string, norm: string): boolean {
  const valueNorm = normalizeForMatch(value);
  return valueNorm.length > 0 && normOffsets(norm, valueNorm).length > 0;
}

/** The normalized offset of a character position in a line. */
function normPos(line: Line, charIndex: number): number {
  const prefix = normalizeForMatch(line.text.slice(0, charIndex));
  return line.start + (prefix.length > 0 ? prefix.length + 1 : 0);
}

/** The original text after the first `count` words of the text. */
function textAfterWords(text: string, count: number): string {
  let seen = 0;
  for (const m of text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    seen += 1;
    if (seen === count) return text.slice((m.index ?? 0) + m[0].length);
  }
  return '';
}

/** A string field: trimmed text, absent, or bad (present but not usable: counted when dropped). */
type Field = { value: string } | { absent: true } | { bad: true };

function field(record: Record<string, unknown>, key: string): Field {
  const v = record[key];
  if (v === undefined || v === null) return { absent: true };
  if (typeof v !== 'string') return { bad: true };
  const t = v.trim();
  if (t.length === 0) return { absent: true };
  if (t.length > PAPER_FACTS_LIMITS.stringMaxChars) return { bad: true };
  return { value: t };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

class Counter {
  readonly counts = emptyPaperFactsLeftOut();
  add(key: PaperFactsLeftOutKey, n = 1): void {
    if (n > 0) this.counts[key] += n;
  }
}

/** Where a kept value was found first: page, then line. Over a limit, the earliest on the pages stay. */
type Pos = [number, number];

function byPos<T extends { pos: Pos }>(a: T, b: T): number {
  return a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1];
}

/** Rule 11: over the limit, keep the first `limit` in page order and count the rest. */
function keepWithinLimit<T extends { pos: Pos }>(list: T[], limit: number, count: Counter, key: PaperFactsLeftOutKey): T[] {
  if (list.length <= limit) return list;
  count.add(key, list.length - limit);
  return [...list].sort(byPos).slice(0, limit);
}

// ============================================================================
// Phones (rule 9 and the printed form)
// ============================================================================

const QUIT_LINE_WORDS = ['quit line', 'quitline', 'smokers'];
const APPEAL_WORDS = ['discharge notice', 'review agent', 'request a review', 'appeal', 'ipro'];

type PhoneCheck = { status: 'trap' } | { status: 'invalid' } | { status: 'ok'; key: string };

/** A phone printed on a line: its digits and the text exactly as printed. */
interface Printed {
  line: Line;
  printed: string;
  index: number;
  end: number;
}

class PhoneBook {
  /** Lines (per page) at or after the first appeal line: phones there are traps. */
  private readonly appealFrom = new Map<number, number>();
  private readonly cleaned: string[];

  constructor(
    private readonly pages: readonly Page[],
    private readonly patientPhones: readonly string[]
  ) {
    this.cleaned = cleanTexts(pages);
    for (const p of pages) {
      const at = p.lines.findIndex((l) => hasAnyListed(l.folded, APPEAL_WORDS));
      if (at >= 0) this.appealFrom.set(p.page, at);
    }
  }

  /** Every line that prints this phone (the phone-on-page rule; never a "Schedule:" line). */
  occurrences(key: string): Line[] {
    const out: Line[] = [];
    for (const p of this.pages) {
      for (const l of p.lines) {
        if (l.label !== 'schedule' && phoneOnPage(key, l.text)) out.push(l);
      }
    }
    return out;
  }

  /**
   * 'invalid' when the value holds a letter or no digit at all (words never
   * ride in a phone field), 'trap' when a trap rule removes it, else 'ok' with
   * its 10-digit key.
   */
  check(raw: string): PhoneCheck {
    if (/\p{L}/u.test(raw) || !/\d/.test(raw)) return { status: 'invalid' };
    const key = phoneKey(raw);
    // 911 and any number that is not 10 digits after dropping a leading 1.
    if (!key) return { status: 'trap' };
    // The patient's own number: equal to a patient phone, or labelled as theirs on a page.
    if (isPatientOwnPhone(raw, this.cleaned, this.patientPhones)) return { status: 'trap' };
    for (const line of this.occurrences(key)) {
      const page = this.pages[line.page - 1];
      const above = line.index > 0 ? page.lines[line.index - 1] : null;
      if (hasAnyListed(line.folded, QUIT_LINE_WORDS) || (above && hasAnyListed(above.folded, QUIT_LINE_WORDS))) {
        return { status: 'trap' };
      }
      const from = this.appealFrom.get(line.page);
      if (from !== undefined && line.index >= from) return { status: 'trap' };
    }
    return { status: 'ok', key };
  }
}

/**
 * The phone as printed, without a bracket the number does not close or open
 * itself ("(718-555-0156" from "MD (718-555-0156)" gives "718-555-0156").
 */
function tidyPrinted(printed: string): string {
  let s = printed.trim();
  if (s.startsWith('(') && !s.includes(')')) s = s.slice(1).trim();
  if (s.endsWith(')') && !s.includes('(')) s = s.slice(0, -1).trim();
  return s;
}

/** Where the phone with this key is printed on the line, as printed. */
function printedOn(line: Line, key: string): Printed[] {
  if (line.label === 'schedule') return [];
  return printedPhones(line.text)
    .filter((ph) => ph.digits === key)
    .map((ph) => ({ line, printed: tidyPrinted(line.text.slice(ph.index, ph.end)), index: ph.index, end: ph.end }));
}

// ============================================================================
// Medicines (rules 2 to 4)
// ============================================================================

const ACTION_WORDS: Readonly<Record<string, PaperMedicationAction>> = {
  start: 'start',
  started: 'start',
  new: 'start',
  change: 'change',
  changed: 'change',
  continue: 'continue',
  stop: 'stop',
  stopped: 'stop',
  discontinue: 'stop',
  discontinued: 'stop',
  hold: 'stop',
};

const HEADING_FILLER = new Set([
  'taking', 'take', 'how', 'you', 'your', 'these', 'this', 'the', 'to', 'should', 'have', 'medication',
  'medications', 'medicine', 'medicines', 'list', 'continued',
]);

/** The action a group heading names, or null when the line is not a group heading (rule 4). */
function headingAction(line: Line): PaperMedicationAction | null {
  if (/\d/.test(line.text) || line.folded.length === 0) return null;
  if (line.whatChanged) return null;
  const words = line.folded.split(' ');
  if (words.length > 7) return null;
  let action: PaperMedicationAction | null = null;
  for (const w of words) {
    const a = ACTION_WORDS[w];
    if (a) {
      action ??= a;
      continue;
    }
    if (!HEADING_FILLER.has(w)) return null;
  }
  return action;
}

/** A leading label such as "Medications:": no digits, at most 5 words. */
function labelledRest(text: string): string | null {
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  const label = text.slice(0, colon);
  if (/\d/.test(label)) return null;
  const words = foldText(label).split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 5) return null;
  return text.slice(colon + 1);
}

const STRENGTH_CAP_CHARS = 80;
const BRACKET_AT_START_RE = /^\s*[([][^()[\]]*[)\]]/;
const TOKEN_RE = /[\s,]*([^\s,;:()[\]]+)/y;

/**
 * The strength printed right after the name (after at most one bracketed other
 * name): a run of numbers and unit or dose-form words that starts with a number
 * and carries a unit word, as printed, and the text of the line after it. A
 * token shaped like a phone, a date or an id ends the run and never counts, so
 * "Jordan Sample 718-555-0199" or "Jordan Sample, 72 y.o. female" is no row.
 * Null when there is none.
 */
function printedStrength(after: string): { strength: string; remainder: string } | null {
  let rest = after;
  const bracket = rest.match(BRACKET_AT_START_RE);
  if (bracket) rest = rest.slice(bracket[0].length);
  TOKEN_RE.lastIndex = 0;
  let end = -1;
  let first = true;
  let unit = false;
  for (let m = TOKEN_RE.exec(rest); m; m = TOKEN_RE.exec(rest)) {
    if (isIdLikeToken(m[1])) break;
    const tokens = foldText(normalizeForMatch(m[1])).split(' ').filter(Boolean);
    const ok =
      tokens.length > 0 &&
      (first ? /^\d/.test(tokens[0]) : true) &&
      tokens.every((t) => /^\d+$/.test(t) || STRENGTH_WORDS.has(t));
    if (!ok) break;
    if (textHasUnit(m[1])) unit = true;
    first = false;
    end = TOKEN_RE.lastIndex;
  }
  if (end < 0 || !unit) return null;
  const printed = rest.slice(0, end).trim().replace(/[.,;:]+$/, '');
  if (printed.length === 0 || normalizeForMatch(printed).length > STRENGTH_CAP_CHARS) return null;
  return { strength: printed, remainder: rest.slice(end) };
}

interface MedName {
  name: string;
  folded: string;
  wordCount: number;
}

function medName(name: string): MedName | null {
  const folded = foldText(name);
  if (folded.length === 0) return null;
  return { name, folded, wordCount: folded.split(' ').length };
}

/**
 * When the line is a row of the medicine (rule 2): its printed strength. A row
 * starts with the medicine's name (or has it right after a leading label such
 * as "Medications:") and prints a strength right after the name. Null when the
 * line is not a row of it.
 */
function rowStrength(line: Line, med: MedName): { strength: string; remainder: string } | null {
  if (line.label === 'schedule' || line.folded.length === 0) return null;
  const candidates = [line.text];
  const rest = labelledRest(line.text);
  if (rest !== null) candidates.push(rest);
  for (const c of candidates) {
    const folded = foldText(c);
    if (folded !== med.folded && !folded.startsWith(`${med.folded} `)) continue;
    const found = printedStrength(textAfterWords(c, med.wordCount));
    if (found !== null) return found;
  }
  return null;
}

interface Row {
  line: Line;
  strength: string;
  /** The text of the row after its printed strength ("by mouth once a day."). */
  remainder: string;
}

/** A line of a field window. */
interface WindowLine {
  line: Line;
  /** The line's normalized text, clipped to the window. */
  norm: string;
  /** True when the whole line is inside the window. */
  whole: boolean;
  /** On the row line: the text after its printed strength. */
  remainder?: string;
}

/** A field window (rule 3). */
interface Window {
  /** Its lines that are not "Schedule:" lines. */
  lines: WindowLine[];
  /** Those lines' normalized text, joined. */
  norm: string;
  /** Folded "Schedule:" lines in the window (evidence for slots only). */
  schedules: string[];
}

const FIELD_WINDOW_CHARS = 500;

function fieldWindow(page: Page, rowEntry: Row, isAnyRow: (line: Line) => boolean): Window {
  const row = rowEntry.line;
  const limit = row.start + FIELD_WINDOW_CHARS;
  const seen = new Set<FieldLabel>();
  if (row.label) seen.add(row.label);
  const lines: WindowLine[] = [
    { line: row, norm: row.norm.slice(0, FIELD_WINDOW_CHARS), whole: row.end <= limit, remainder: rowEntry.remainder },
  ];
  const schedules: string[] = [];
  for (let j = row.index + 1; j < page.lines.length; j += 1) {
    const line = page.lines[j];
    if (line.norm.length > 0 && line.start >= limit) break;
    if (isAnyRow(line) || headingAction(line) !== null) break;
    if (line.label && seen.has(line.label)) break;
    if (line.label) seen.add(line.label);
    if (line.label === 'schedule') {
      schedules.push(line.schedule);
      continue;
    }
    if (line.norm.length === 0) continue;
    lines.push({ line, norm: page.norm.slice(line.start, Math.min(line.end, limit)), whole: line.end <= limit });
  }
  return { lines, norm: lines.map((l) => l.norm).filter(Boolean).join(' '), schedules };
}

const SCHEDULE_COLUMNS: Readonly<Record<PaperScheduleSlot, readonly string[]>> = {
  morning: ['morning'],
  noon: ['around noon', 'noon'],
  evening: ['evening'],
  bedtime: ['bedtime'],
  as_needed: ['as needed'],
};

/**
 * The other name sits inside brackets right after the medicine's name or
 * strength, on a line that starts with the name ("furosemide (LASIX)"). Never
 * from text past the end of that line.
 */
function bracketedAfterName(pages: readonly Page[], med: MedName, strength: string | undefined, other: string): boolean {
  const strengthFolded = strength ? foldText(strength) : '';
  for (const p of pages) {
    for (const line of p.lines) {
      if (line.folded.length === 0) continue;
      if (line.folded !== med.folded && !line.folded.startsWith(`${med.folded} `)) continue;
      const after = textAfterWords(line.text, med.wordCount);
      const m = after.match(/^([^()[\]]*)[([]([^()[\]]*)[)\]]/);
      if (!m) continue;
      const between = foldText(m[1]);
      const betweenOk =
        between.length === 0 ||
        between === strengthFolded ||
        between.split(' ').every((t) => /^\d+$/.test(t) || STRENGTH_WORDS.has(t));
      if (!betweenOk) continue;
      if (hasPhrase(foldText(m[2]), other)) return true;
    }
  }
  return false;
}

/** The same text on the normalizeForMatch form, and not empty. */
function sameText(a: string, b: string): boolean {
  const x = normalizeForMatch(a);
  return x.length > 0 && x === normalizeForMatch(b);
}

/** The sentences of a line: split after ".", "?" or "!" followed by a space. */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/**
 * instructions and note: one whole line of a window (after an optional label
 * such as "Note:"), or one whole sentence of a line, or the rest of the row
 * after its strength; never a cut of a line and never across lines, so a
 * negation in front can never be dropped. A field-labelled line never counts.
 */
function wholeLineOrSentence(windows: readonly Window[], value: string): boolean {
  return windows.some((w) =>
    w.lines.some((l) => {
      if (!l.whole || l.line.label !== null || l.line.whatChanged) return false;
      const texts = [l.line.text];
      const rest = labelledRest(l.line.text);
      if (rest !== null) texts.push(rest);
      if (l.remainder !== undefined) texts.push(l.remainder);
      return texts.some((t) => sameText(t, value) || sentencesOf(t).some((sentence) => sameText(sentence, value)));
    })
  );
}

const NEGATION_WORDS = new Set(['not', 'no', 'never', 'without', 'unless', 'stop']);

function hasNegation(norm: string): boolean {
  const tokens = foldText(norm).split(' ');
  return tokens.some((t, i) => NEGATION_WORDS.has(t) || (t === 'don' && tokens[i + 1] === 't'));
}

/**
 * duration: a phrase inside one line of a window, refused when a negation
 * word (not, no, do not, don't, never, without, unless, stop) sits before it
 * on that line.
 */
function durationIn(windows: readonly Window[], value: string): boolean {
  const valueNorm = normalizeForMatch(value);
  if (valueNorm.length === 0) return false;
  return windows.some((w) =>
    w.lines.some((l) =>
      normOffsets(l.norm, valueNorm).some((at) => !hasNegation(l.norm.slice(0, Math.max(0, at))))
    )
  );
}

const LABEL_PREFIX: Readonly<Record<'signed' | 'for' | 'last' | 'whatChanged', RegExp>> = {
  signed: /^\s*signed\s+by\s*:?\s*/i,
  for: /^\s*for\s*:\s*/i,
  last: /^\s*last\s+time\s+this\s+was\s+given\s*:?\s*/i,
  whatChanged: /^\s*what\s+changed\s*:?\s*/i,
};

/**
 * signedBy, purpose, whatChanged: the value is the whole rest of its labelled
 * line in a window, trimmed. lastGiven: its dose is the rest before " on ",
 * its time the rest after it (the whole rest when there is no " on ").
 */
function restOfLabelledLine(
  windows: readonly Window[],
  value: string,
  where: 'signed' | 'for' | 'whatChanged' | 'lastDose' | 'lastAt'
): boolean {
  const label = where === 'lastDose' || where === 'lastAt' ? 'last' : where;
  return windows.some((w) =>
    w.lines.some((l) => {
      if (!l.whole) return false;
      if (label === 'whatChanged' ? !l.line.whatChanged : l.line.label !== label) return false;
      const rest = l.line.text.replace(LABEL_PREFIX[label], '').trim();
      if (label !== 'last') return sameText(rest, value);
      const on = rest.match(/^(.*?)\s+on\s+(.*)$/i);
      const part = on ? (where === 'lastDose' ? on[1] : on[2]) : rest;
      return sameText(part, value);
    })
  );
}

/** The value is on a "Commonly known as" line of one of the windows. */
function onCommonlyKnownLine(windows: readonly Window[], other: string): boolean {
  return windows.some((w) =>
    w.lines.some((l) => {
      if (l.line.label !== 'commonly') return false;
      const rest = l.line.text.replace(/^\s*commonly\s+known\s+as\s*:?/i, '');
      return hasPhrase(foldText(rest), other);
    })
  );
}

interface CheckedMed {
  med: MedName;
  out: Omit<PaperMedication, 'pharmacyName' | 'pages'>;
  pages: number[];
  pos: Pos;
}

function checkMedications(raw: Record<string, unknown>, pages: readonly Page[], count: Counter): CheckedMed[] {
  const items = asList(raw.medications);
  // Every valid name in the reply ends a field window at its rows.
  const replyNames: MedName[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    const f = rec ? field(rec, 'name') : ({ absent: true } as Field);
    if ('value' in f) {
      const m = medName(f.value);
      if (m) replyNames.push(m);
    }
  }
  const rowCache = new Map<Line, boolean>();
  const isAnyRow = (line: Line): boolean => {
    let hit = rowCache.get(line);
    if (hit === undefined) {
      hit = replyNames.some((m) => rowStrength(line, m) !== null);
      rowCache.set(line, hit);
    }
    return hit;
  };

  const out: CheckedMed[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) {
      count.add('medicine');
      continue;
    }
    const nameField = field(rec, 'name');
    const med = 'value' in nameField ? medName(nameField.value) : null;
    if (!med || seen.has(med.folded) || isDoseFormName(med.name)) {
      count.add('medicine');
      continue;
    }
    // A medicine is kept only when its name is on a page and it has at least one row there.
    const rows: Row[] = [];
    for (const p of pages) {
      for (const line of p.lines) {
        const found = rowStrength(line, med);
        if (found !== null) rows.push({ line, strength: found.strength, remainder: found.remainder });
      }
    }
    const medPages = pages.filter((p) => p.lines.some((l) => hasPhrase(l.folded, med.name))).map((p) => p.page);
    if (rows.length === 0 || medPages.length === 0) {
      count.add('medicine');
      continue;
    }
    seen.add(med.folded);
    const windows = rows.map((r) => fieldWindow(pages[r.line.page - 1], r, isAnyRow));

    // Action (rule 4): the nearest group heading above every row must agree.
    const actions = rows.map((r) => {
      const lines = pages[r.line.page - 1].lines;
      for (let j = r.line.index - 1; j >= 0; j -= 1) {
        const a = headingAction(lines[j]);
        if (a) return a;
      }
      return 'unknown' as PaperMedicationAction;
    });
    const action: PaperMedicationAction = actions.every((a) => a === actions[0]) ? actions[0] : 'unknown';

    // Strength: only the row's own numbers plus unit and dose-form words; stored as printed on that row.
    const strengthField = field(rec, 'strength');
    let keptStrength: string | undefined;
    if ('value' in strengthField) {
      const tokens = foldText(normalizeForMatch(strengthField.value)).split(' ').filter(Boolean);
      const words = tokens.filter((t) => !/^\d+$/.test(t));
      const numbers = numbersOf(normalizeForMatch(strengthField.value));
      const row =
        numbers.length > 0 && words.every((w) => STRENGTH_WORDS.has(w))
          ? rows.find((r) => {
              const have = new Set(numbersOf(normalizeForMatch(r.strength)));
              return numbers.every((n) => have.has(n));
            })
          : undefined;
      if (row) keptStrength = row.strength;
      else count.add('medicineField');
    } else if ('bad' in strengthField) count.add('medicineField');

    // Other names: from a "Commonly known as" line of its own window, or in brackets right after its name.
    const commonNames: string[] = [];
    const seenNames = new Set<string>();
    let overLimit = 0;
    for (const entry of asList(rec.commonNames)) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        if (entry !== null && entry !== undefined && entry !== '') count.add('medicineField');
        continue;
      }
      const other = entry.trim();
      const otherFolded = foldText(other);
      if (
        other.length > PAPER_FACTS_LIMITS.stringMaxChars ||
        otherFolded.length === 0 ||
        otherFolded === med.folded ||
        isDoseFormName(other)
      ) {
        count.add('medicineField');
        continue;
      }
      if (seenNames.has(otherFolded)) continue;
      seenNames.add(otherFolded);
      if (!onCommonlyKnownLine(windows, other) && !bracketedAfterName(pages, med, keptStrength, other)) {
        count.add('medicineField');
        continue;
      }
      if (commonNames.length >= PAPER_FACTS_LIMITS.commonNamesPerMedicine) {
        overLimit += 1;
        continue;
      }
      commonNames.push(other);
    }
    count.add('medicineField', overLimit);

    const kept: Omit<PaperMedication, 'pharmacyName' | 'pages'> = {
      name: med.name,
      ...(keptStrength !== undefined ? { strength: keptStrength } : {}),
      commonNames,
      action,
    };

    // How each text field must sit in a window: a whole line or sentence, a phrase
    // with no negation before it, or the whole rest of its labelled line.
    const passes = (key: 'instructions' | 'duration' | 'purpose' | 'signedBy' | 'whatChanged' | 'note', value: string): boolean => {
      switch (key) {
        case 'instructions':
        case 'note':
          return wholeLineOrSentence(windows, value);
        case 'duration':
          return durationIn(windows, value);
        case 'purpose':
          return restOfLabelledLine(windows, value, 'for');
        case 'signedBy':
          return restOfLabelledLine(windows, value, 'signed');
        case 'whatChanged':
          return restOfLabelledLine(windows, value, 'whatChanged');
      }
    };
    const textField = (key: 'instructions' | 'duration' | 'purpose' | 'signedBy' | 'whatChanged' | 'note'): string | undefined => {
      const f = field(rec, key);
      if ('value' in f) {
        if (passes(key, f.value)) return f.value;
        count.add('medicineField');
      } else if ('bad' in f) count.add('medicineField');
      return undefined;
    };

    const instructions = textField('instructions');
    if (instructions !== undefined) kept.instructions = instructions;

    // Schedule: a "Schedule:" line in a window that names the column.
    if (rec.schedule !== undefined && rec.schedule !== null) {
      const asked = new Set<PaperScheduleSlot>();
      for (const slot of asList(rec.schedule)) {
        if (typeof slot !== 'string' || !(PAPER_SCHEDULE_SLOTS as readonly string[]).includes(slot)) {
          count.add('medicineField');
          continue;
        }
        asked.add(slot as PaperScheduleSlot);
      }
      if (!Array.isArray(rec.schedule)) count.add('medicineField');
      const slots: PaperScheduleSlot[] = [];
      for (const slot of PAPER_SCHEDULE_SLOTS) {
        if (!asked.has(slot)) continue;
        const named = windows.some((w) => w.schedules.some((s) => SCHEDULE_COLUMNS[slot].some((column) => hasPhrase(s, column))));
        if (named) slots.push(slot);
        else count.add('medicineField');
      }
      if (slots.length > 0) kept.schedule = slots;
    }

    const duration = textField('duration');
    if (duration !== undefined) kept.duration = duration;
    const purpose = textField('purpose');
    if (purpose !== undefined) kept.purpose = purpose;
    const signedBy = textField('signedBy');
    if (signedBy !== undefined) kept.signedBy = signedBy;

    // Last time this was given: dose and time, each on its own, from that line only.
    const lastGivenRaw = rec.lastGiven;
    if (lastGivenRaw !== undefined && lastGivenRaw !== null) {
      const lg = asRecord(lastGivenRaw);
      if (!lg) count.add('medicineField');
      else {
        const lastGiven: { dose?: string; at?: string } = {};
        for (const key of ['dose', 'at'] as const) {
          const f = field(lg, key);
          if ('value' in f) {
            if (restOfLabelledLine(windows, f.value, key === 'dose' ? 'lastDose' : 'lastAt')) lastGiven[key] = f.value;
            else count.add('medicineField');
          } else if ('bad' in f) count.add('medicineField');
        }
        if (lastGiven.dose !== undefined || lastGiven.at !== undefined) kept.lastGiven = lastGiven;
      }
    }

    const whatChanged = textField('whatChanged');
    if (whatChanged !== undefined) kept.whatChanged = whatChanged;
    const note = textField('note');
    if (note !== undefined) kept.note = note;

    out.push({ med, out: kept, pages: medPages, pos: [rows[0].line.page, rows[0].line.index] });
  }

  // An other name never also names another kept medicine (by its name or one of its other names).
  for (const m of out) {
    const elsewhere = new Set<string>();
    for (const o of out) {
      if (o === m) continue;
      elsewhere.add(o.med.folded);
      for (const c of o.out.commonNames) elsewhere.add(foldText(c));
    }
    const keep = m.out.commonNames.filter((c) => !elsewhere.has(foldText(c)));
    count.add('medicineField', m.out.commonNames.length - keep.length);
    m.out.commonNames = keep;
  }

  return keepWithinLimit(out, PAPER_FACTS_LIMITS.medications, count, 'medicine');
}

// ============================================================================
// Follow-ups (rule 6)
// ============================================================================

const FOLLOW_UP_BLOCK_CHARS = 600;

interface Anchor {
  title?: string;
  provider?: string;
  lines: Line[];
}

interface Block {
  anchor: Line;
  lines: Line[];
  limit: number;
  norm: string;
}

function anchorLines(pages: readonly Page[], text: string): Line[] {
  const out: Line[] = [];
  for (const p of pages) for (const l of p.lines) if (l.folded.length > 0 && hasPhrase(l.folded, text)) out.push(l);
  return out;
}

function followUpBlock(page: Page, anchor: Line, stops: ReadonlySet<Line>): Block {
  const limit = anchor.start + FOLLOW_UP_BLOCK_CHARS;
  const lines: Line[] = [anchor];
  let end = anchor.end;
  for (let j = anchor.index + 1; j < page.lines.length; j += 1) {
    const line = page.lines[j];
    if (stops.has(line)) break;
    if (line.norm.length > 0 && line.start >= limit) break;
    if (line.label === 'schedule' || line.norm.length === 0) continue;
    lines.push(line);
    end = line.end;
  }
  return { anchor, lines, limit, norm: page.norm.slice(anchor.start, Math.min(end, limit)) };
}

function phoneInBlock(block: Block, key: string): Printed | null {
  for (const line of block.lines) {
    for (const ph of printedOn(line, key)) if (normPos(line, ph.end) <= block.limit + 1) return ph;
  }
  return null;
}

/** YYYY-MM-DD from the value: as is, or the one date the value spells out. */
function isoDateOf(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const dates = readDates(value, { language: 'en' }).filter((d) => d.iso !== null);
  return dates.length === 1 ? dates[0].iso : null;
}

/** Lines of the block that hold the date's month, day and year. */
function dateLines(block: Block, iso: string): Line[] {
  return block.lines.filter(
    (line) => line.start < block.limit && readDates(line.text, { language: 'en' }).some((d) => d.candidates.includes(iso))
  );
}

/** A clock time: "10:00", "9:00 AM", "9:00 p.m.". */
const CLOCK_TIME_RE = /^\d{1,2}:\d{2}(?:\s?[ap]\.?m\.?)?$/i;

interface CheckedFollowUp {
  out: PaperFollowUp;
  phoneKey: string | null;
  pos: Pos;
}

function checkFollowUps(raw: Record<string, unknown>, pages: readonly Page[], phones: PhoneBook, count: Counter): CheckedFollowUp[] {
  const items = asList(raw.followUps);
  // First pass: find each follow-up's title line (its provider line when it has no title).
  const anchors: Array<{ rec: Record<string, unknown>; anchor: Anchor } | null> = items.map((item) => {
    const rec = asRecord(item);
    if (!rec) return null;
    const title = field(rec, 'title');
    const provider = field(rec, 'provider');
    const t = 'value' in title ? title.value : undefined;
    const pr = 'value' in provider ? provider.value : undefined;
    const key = t ?? pr;
    if (!key || foldText(key).length === 0) return null;
    return { rec, anchor: { title: t, provider: pr, lines: anchorLines(pages, key) } };
  });
  // Lines that end another follow-up's block: the title or provider lines of every follow-up found on a page.
  const stopLinesFor = (self: number): Set<Line> => {
    const stops = new Set<Line>();
    anchors.forEach((a, i) => {
      if (!a || i === self || a.anchor.lines.length === 0) return;
      for (const l of a.anchor.lines) stops.add(l);
      if (a.anchor.title && a.anchor.provider) for (const l of anchorLines(pages, a.anchor.provider)) stops.add(l);
    });
    return stops;
  };

  const out: CheckedFollowUp[] = [];
  anchors.forEach((entry, i) => {
    if (!entry || entry.anchor.lines.length === 0) {
      count.add('followUp');
      return;
    }
    const { rec, anchor } = entry;
    const stops = stopLinesFor(i);
    // A title or provider string that is present but unusable is a dropped field.
    for (const key of ['title', 'provider'] as const) if ('bad' in field(rec, key)) count.add('followUpField');

    const blocks = anchor.lines.map((l) => followUpBlock(pages[l.page - 1], l, stops));
    const phone = field(rec, 'phone');
    const phoneStatus = 'value' in phone ? phones.check(phone.value) : null;
    const date = field(rec, 'date');
    const iso = 'value' in date ? isoDateOf(date.value) : null;

    const textKeys = ['provider', 'department', 'place', 'address', 'reason', 'window'] as const;
    const score = (b: Block): number => {
      let s = 0;
      for (const key of textKeys) {
        const f = field(rec, key);
        if ('value' in f && phraseIn(f.value, b.norm)) s += 1;
      }
      if (phoneStatus?.status === 'ok' && phoneInBlock(b, phoneStatus.key)) s += 1;
      if (iso && dateLines(b, iso).length > 0) s += 1;
      return s;
    };
    let block = blocks[0];
    let best = -1;
    for (const b of blocks) {
      const s = score(b);
      if (s > best) {
        block = b;
        best = s;
      }
    }

    const kept: Partial<Record<(typeof textKeys)[number], string>> = {};
    for (const key of textKeys) {
      const f = field(rec, key);
      if ('value' in f) {
        if (phraseIn(f.value, block.norm)) kept[key] = f.value;
        else count.add('followUpField');
      } else if ('bad' in f) count.add('followUpField');
    }

    let key: string | null = null;
    let keptPhone: string | undefined;
    if (phoneStatus) {
      const printed = phoneStatus.status === 'ok' ? phoneInBlock(block, phoneStatus.key) : null;
      if (phoneStatus.status === 'trap') count.add('trapPhone');
      else if (phoneStatus.status === 'ok' && printed) {
        keptPhone = printed.printed;
        key = phoneStatus.key;
      } else count.add('followUpField');
    } else if ('bad' in phone) count.add('followUpField');

    // Date: one line in the block holds its month, day and year; the time is a clock time on that line.
    let keptDate: string | undefined;
    let onDateLines: Line[] = [];
    if ('value' in date) {
      onDateLines = iso ? dateLines(block, iso) : [];
      if (iso && onDateLines.length > 0) keptDate = iso;
      else count.add('followUpField');
    } else if ('bad' in date) count.add('followUpField');
    const time = field(rec, 'time');
    let keptTime: string | undefined;
    if ('value' in time) {
      const timeNorm = normalizeForMatch(time.value);
      const onLine =
        CLOCK_TIME_RE.test(time.value) && timeNorm.length > 0 && onDateLines.some((l) => normOffsets(l.norm, timeNorm).length > 0);
      if (keptDate && onLine) keptTime = time.value;
      else count.add('followUpField');
    } else if ('bad' in time) count.add('followUpField');

    // Notes: at most 3, each one phrase in the block.
    const notes: string[] = [];
    let overLimit = 0;
    for (const entryNote of asList(rec.notes)) {
      if (typeof entryNote !== 'string' || entryNote.trim().length === 0) {
        if (entryNote !== null && entryNote !== undefined && entryNote !== '') count.add('followUpField');
        continue;
      }
      const note = entryNote.trim();
      if (note.length > PAPER_FACTS_LIMITS.stringMaxChars || !phraseIn(note, block.norm)) {
        count.add('followUpField');
        continue;
      }
      if (notes.includes(note)) continue;
      if (notes.length >= PAPER_FACTS_LIMITS.notesPerFollowUp) {
        overLimit += 1;
        continue;
      }
      notes.push(note);
    }
    count.add('followUpField', overLimit);

    // Kind: only the follow-up's own title (or provider) line.
    const referral = hasAnyListed(block.anchor.folded, ['referral', 'refer']);
    const fu: PaperFollowUp = {
      kind: referral ? 'referral' : keptDate ? 'visit' : 'referral',
      ...(anchor.title !== undefined ? { title: anchor.title } : {}),
      ...(kept.provider !== undefined ? { provider: kept.provider } : {}),
      ...(kept.department !== undefined ? { department: kept.department } : {}),
      ...(kept.place !== undefined ? { place: kept.place } : {}),
      ...(kept.address !== undefined ? { address: kept.address } : {}),
      ...(keptPhone !== undefined ? { phone: keptPhone } : {}),
      ...(keptDate !== undefined ? { date: keptDate } : {}),
      ...(keptTime !== undefined ? { time: keptTime } : {}),
      ...(kept.window !== undefined ? { window: kept.window } : {}),
      ...(kept.reason !== undefined ? { reason: kept.reason } : {}),
      notes,
      pages: [...new Set(anchor.lines.map((l) => l.page))].sort((a, b) => a - b),
    };
    out.push({ out: fu, phoneKey: key, pos: [anchor.lines[0].page, anchor.lines[0].index] });
  });
  return keepWithinLimit(out, PAPER_FACTS_LIMITS.followUps, count, 'followUp');
}

// ============================================================================
// Pharmacies (rule 5)
// ============================================================================

const PHARMACY_WINDOW_CHARS = 300;
const PHARMACY_ANCHOR_WORDS = ['pick up', 'pharmacy', 'pharmacies'];

interface CheckedPharmacy {
  out: PaperPharmacy;
  phoneKey: string | null;
  pos: Pos;
}

function checkPharmacies(
  raw: Record<string, unknown>,
  pages: readonly Page[],
  meds: readonly CheckedMed[],
  phones: PhoneBook,
  followUpNumbers: ReadonlySet<string>,
  count: Counter
): CheckedPharmacy[] {
  const out: CheckedPharmacy[] = [];
  const seen = new Set<string>();
  for (const item of asList(raw.pharmacies)) {
    const rec = asRecord(item);
    const nameField = rec ? field(rec, 'name') : ({ absent: true } as Field);
    if (!rec || !('value' in nameField)) {
      count.add('pharmacy');
      continue;
    }
    const name = nameField.value;
    const nameNorm = normalizeForMatch(name);
    const nameFolded = foldText(name);
    if (!nameFolded || seen.has(nameFolded)) {
      count.add('pharmacy');
      continue;
    }
    // Each place the name is printed within 300 characters after a "pick up" or "pharmacy" word,
    // with the 300 characters after the name.
    const spots: Array<{ page: Page; from: number; to: number; norm: string; line: Line }> = [];
    for (const p of pages) {
      const anchors = PHARMACY_ANCHOR_WORDS.flatMap((w) => normOffsets(p.norm, w).map((at) => at + w.length));
      for (const at of normOffsets(p.norm, nameNorm)) {
        if (!anchors.some((end) => end <= at && at - end <= PHARMACY_WINDOW_CHARS)) continue;
        const line = p.lines.find((l) => l.norm.length > 0 && l.start <= at && at < l.end + 1) ?? p.lines[0];
        const to = at + nameNorm.length + PHARMACY_WINDOW_CHARS;
        spots.push({ page: p, from: at, to, norm: p.norm.slice(at, to), line });
      }
    }
    if (spots.length === 0) {
      count.add('pharmacy');
      continue;
    }
    seen.add(nameFolded);

    const address = field(rec, 'address');
    const phone = field(rec, 'phone');
    const phoneStatus = 'value' in phone ? phones.check(phone.value) : null;

    const phoneInSpot = (spot: (typeof spots)[number], key: string): Printed | null => {
      for (const line of spot.page.lines) {
        for (const ph of printedOn(line, key)) {
          const begin = normPos(line, ph.index);
          if (begin >= spot.from && normPos(line, ph.end) <= spot.to + 1) return ph;
        }
      }
      return null;
    };

    // The spot where the most of the fields pass.
    let best = spots[0];
    let bestScore = -1;
    for (const spot of spots) {
      let score = 0;
      if ('value' in address && phraseIn(address.value, spot.norm)) score += 1;
      if (phoneStatus?.status === 'ok' && phoneInSpot(spot, phoneStatus.key)) score += 1;
      if (score > bestScore) {
        best = spot;
        bestScore = score;
      }
    }

    let keptAddress: string | undefined;
    if ('value' in address) {
      if (phraseIn(address.value, best.norm)) keptAddress = address.value;
      else count.add('pharmacy');
    } else if ('bad' in address) count.add('pharmacy');

    let key: string | null = null;
    let keptPhone: string | undefined;
    if (phoneStatus) {
      const printed = phoneStatus.status === 'ok' ? phoneInSpot(best, phoneStatus.key) : null;
      if (phoneStatus.status === 'trap') count.add('trapPhone');
      // One number, one meaning: a follow-up's number is never also a pharmacy's.
      else if (phoneStatus.status === 'ok' && printed && !followUpNumbers.has(phoneStatus.key)) {
        keptPhone = printed.printed;
        key = phoneStatus.key;
      } else count.add('pharmacy');
    } else if ('bad' in phone) count.add('pharmacy');

    // The medicines listed: kept medicines named within the 300 characters after the name.
    const listed: string[] = [];
    const bestFolded = foldText(best.norm);
    for (const entry of asList(rec.medications)) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        if (entry !== null && entry !== undefined && entry !== '') count.add('pharmacy');
        continue;
      }
      const wanted = entry.trim();
      const wantedFolded = foldText(wanted);
      const match = meds.find(
        (m) => m.med.folded === wantedFolded || m.out.commonNames.some((c) => foldText(c) === wantedFolded)
      );
      if (!match || !hasPhrase(bestFolded, wanted)) {
        count.add('pharmacy');
        continue;
      }
      if (!listed.includes(match.med.name)) listed.push(match.med.name);
    }
    const pharmacy: PaperPharmacy = {
      name,
      ...(keptAddress !== undefined ? { address: keptAddress } : {}),
      ...(keptPhone !== undefined ? { phone: keptPhone } : {}),
      medications: listed,
      pages: [...new Set(spots.map((s) => s.page.page))].sort((a, b) => a - b),
    };
    out.push({ out: pharmacy, phoneKey: key, pos: [spots[0].page.page, spots[0].line.index] });
  }
  return keepWithinLimit(out, PAPER_FACTS_LIMITS.pharmacies, count, 'pharmacy');
}

// ============================================================================
// Help contacts (rule 7)
// ============================================================================

const PURPOSE_WORDS: ReadonlyArray<[PaperHelpPurpose, readonly string[]]> = [
  ['questions', ['question', 'concern', 'test result', 'unit']],
  ['hospital_main', ['main']],
  ['patient_services', ['patient services']],
  ['care_coordination', ['care coordination', 'social work']],
  ['other', ['call', 'contact', 'help']],
];

const PURPOSES = PURPOSE_WORDS.map(([p]) => p);

function purposeWordsOf(purpose: PaperHelpPurpose): readonly string[] {
  return PURPOSE_WORDS.find(([p]) => p === purpose)?.[1] ?? [];
}

/** The first purpose whose words the text holds, or null. */
function firstPurpose(folded: string): PaperHelpPurpose | null {
  for (const [purpose, words] of PURPOSE_WORDS) if (hasAnyListed(folded, words)) return purpose;
  return null;
}

/** The line above split into cells on runs of two or more spaces, a tab or "|". */
function cellsOf(text: string): string[] {
  return text
    .split(/ {2,}|\t|\|/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

/** The line above, skipping "Schedule:" lines (they are never evidence here). */
function lineAbove(page: Page, line: Line, steps: number): Line | null {
  let seen = 0;
  for (let j = line.index - 1; j >= 0; j -= 1) {
    if (page.lines[j].label === 'schedule') continue;
    seen += 1;
    if (seen === steps) return page.lines[j];
  }
  return null;
}

function helpOccurrencePasses(page: Page, line: Line, key: string, purpose: PaperHelpPurpose, label: string): boolean {
  const labelWords = foldText(label).split(' ').filter(Boolean);
  if (labelWords.length === 0) return false;
  const above = lineAbove(page, line, 1);
  const twoAbove = lineAbove(page, line, 2);
  const distinct = [...new Set(printedPhones(line.text).map((p) => p.digits))];
  if (distinct.length >= 2 && above) {
    const cells = cellsOf(above.text);
    if (cells.length === distinct.length) {
      const cell = foldText(cells[distinct.indexOf(key)]);
      if (firstPurpose(cell) !== purpose) return false;
      const have = new Set([...cell.split(' '), ...line.folded.split(' ')]);
      return labelWords.every((w) => have.has(w));
    }
  }
  const have = new Set([...line.folded.split(' '), ...(above ? above.folded.split(' ') : [])]);
  if (!labelWords.every((w) => have.has(w))) return false;
  const words = purposeWordsOf(purpose);
  return [line, above, twoAbove].some((l) => l !== null && hasAnyListed(l.folded, words));
}

interface CheckedHelp {
  out: PaperHelpContact;
  phoneKey: string;
  pos: Pos;
}

function checkHelpContacts(
  raw: Record<string, unknown>,
  pages: readonly Page[],
  phones: PhoneBook,
  taken: ReadonlySet<string>,
  count: Counter
): CheckedHelp[] {
  const out: CheckedHelp[] = [];
  const seen = new Set<string>();
  for (const item of asList(raw.helpContacts)) {
    const rec = asRecord(item);
    if (!rec) {
      count.add('helpContact');
      continue;
    }
    const purpose = rec.purpose;
    const label = field(rec, 'label');
    const phone = field(rec, 'phone');
    if (!('value' in phone)) {
      count.add('helpContact');
      continue;
    }
    const status = phones.check(phone.value);
    if (status.status === 'trap') {
      count.add('trapPhone');
      continue;
    }
    if (
      status.status !== 'ok' ||
      typeof purpose !== 'string' ||
      !(PURPOSES as readonly string[]).includes(purpose) ||
      !('value' in label)
    ) {
      count.add('helpContact');
      continue;
    }
    const passing = phones
      .occurrences(status.key)
      .filter((line) => helpOccurrencePasses(pages[line.page - 1], line, status.key, purpose as PaperHelpPurpose, label.value));
    // One number, one meaning: a follow-up's or pharmacy's number is never a help contact.
    if (passing.length === 0 || taken.has(status.key) || seen.has(status.key)) {
      count.add('helpContact');
      continue;
    }
    seen.add(status.key);
    const printed = printedOn(passing[0], status.key)[0];
    out.push({
      out: {
        purpose: purpose as PaperHelpPurpose,
        label: label.value,
        phone: printed.printed,
        pages: [...new Set(passing.map((l) => l.page))].sort((a, b) => a - b),
      },
      phoneKey: status.key,
      pos: [passing[0].page, passing[0].index],
    });
  }
  return keepWithinLimit(out, PAPER_FACTS_LIMITS.helpContacts, count, 'helpContact');
}

// ============================================================================
// Other contacts (rule 8)
// ============================================================================

const OTHER_CONTACT_CHARS = 120;
const CREDENTIAL_WORDS = ['md', 'do', 'np', 'pa', 'dr', 'clinic', 'center', 'hospital', 'practice', 'office'];

/** The phone as printed on the line when name, place and phone sit within 120 characters there; else null. */
function otherContactOnLine(line: Line, key: string, name: string, place: string | undefined): Printed | null {
  const nameNorm = normalizeForMatch(name);
  const nameAt = normOffsets(line.norm, nameNorm).map((at) => [at, at + nameNorm.length]);
  if (nameAt.length === 0) return null;
  const placeNorm = place ? normalizeForMatch(place) : '';
  const placeAt = place ? normOffsets(line.norm, placeNorm).map((at) => [at, at + placeNorm.length]) : [[-1, -1]];
  if (placeAt.length === 0) return null;
  for (const ph of printedOn(line, key)) {
    const span = [normPos(line, ph.index) - line.start, normPos(line, ph.end) - line.start];
    for (const n of nameAt) {
      for (const pl of placeAt) {
        const spans = [n, span, ...(place ? [pl] : [])];
        const from = Math.min(...spans.map((s) => s[0]));
        const to = Math.max(...spans.map((s) => s[1]));
        if (to - from <= OTHER_CONTACT_CHARS) return ph;
      }
    }
  }
  return null;
}

interface CheckedOther {
  out: PaperOtherContact;
  pos: Pos;
}

function checkOtherContacts(
  raw: Record<string, unknown>,
  phones: PhoneBook,
  taken: ReadonlySet<string>,
  count: Counter
): CheckedOther[] {
  const out: CheckedOther[] = [];
  const seen = new Set<string>();
  for (const item of asList(raw.otherContacts)) {
    const rec = asRecord(item);
    if (!rec) {
      count.add('otherContact');
      continue;
    }
    const name = field(rec, 'name');
    const place = field(rec, 'place');
    const phone = field(rec, 'phone');
    if (!('value' in phone)) {
      count.add('otherContact');
      continue;
    }
    const status = phones.check(phone.value);
    if (status.status === 'trap') {
      count.add('trapPhone');
      continue;
    }
    if (status.status !== 'ok' || !('value' in name) || 'bad' in place) {
      count.add('otherContact');
      continue;
    }
    const placeValue = 'value' in place ? place.value : undefined;
    const credential = hasAnyListed(foldText(`${name.value} ${placeValue ?? ''}`), CREDENTIAL_WORDS);
    const hits = phones
      .occurrences(status.key)
      .map((l) => otherContactOnLine(l, status.key, name.value, placeValue))
      .filter((p): p is Printed => p !== null);
    // One number, one meaning: a help contact (or a follow-up's or pharmacy's number) is never an other contact.
    if (!credential || hits.length === 0 || taken.has(status.key) || seen.has(status.key)) {
      count.add('otherContact');
      continue;
    }
    seen.add(status.key);
    out.push({
      out: {
        name: name.value,
        ...(placeValue !== undefined ? { place: placeValue } : {}),
        phone: hits[0].printed,
        pages: [...new Set(hits.map((h) => h.line.page))].sort((a, b) => a - b),
      },
      pos: [hits[0].line.page, hits[0].line.index],
    });
  }
  return keepWithinLimit(out, PAPER_FACTS_LIMITS.otherContacts, count, 'otherContact');
}

// ============================================================================
// Main
// ============================================================================

/** Every value the reply offers, kept only when the pages show it. Null when nothing survives. */
export function verifyPaperFacts(
  raw: unknown,
  pageTexts: string[],
  opts: VerifyPaperFactsOptions
): DischargePaperFacts | null {
  const reply = asRecord(raw);
  if (!reply) return null;
  const pages = buildPages(Array.isArray(pageTexts) ? pageTexts : []);
  if (pages.length === 0) return null;
  const count = new Counter();
  const phones = new PhoneBook(pages, (opts.patientPhones ?? []).filter((p) => typeof p === 'string'));

  const meds = checkMedications(reply, pages, count);
  const followUps = checkFollowUps(reply, pages, phones, count);
  const followUpNumbers = new Set(followUps.map((f) => f.phoneKey).filter((k): k is string => k !== null));
  const pharmacies = checkPharmacies(reply, pages, meds, phones, followUpNumbers, count);

  const officeNumbers = new Set<string>(followUpNumbers);
  for (const p of pharmacies) if (p.phoneKey) officeNumbers.add(p.phoneKey);
  const help = checkHelpContacts(reply, pages, phones, officeNumbers, count);
  const taken = new Set([...officeNumbers, ...help.map((h) => h.phoneKey)]);
  const others = checkOtherContacts(reply, phones, taken, count);

  // Each medicine a pharmacy lists gets that pharmacy's name (the first pharmacy wins).
  const pharmacyOf = new Map<string, string>();
  for (const p of pharmacies) for (const m of p.out.medications) if (!pharmacyOf.has(m)) pharmacyOf.set(m, p.out.name);

  // Built in the type's field order, so a stored row always reads the same way.
  const medications: PaperMedication[] = meds.map(({ out, pages: medPages }) => {
    const pharmacyName = pharmacyOf.get(out.name);
    return {
      name: out.name,
      ...(out.strength !== undefined ? { strength: out.strength } : {}),
      commonNames: out.commonNames,
      action: out.action,
      ...(out.instructions !== undefined ? { instructions: out.instructions } : {}),
      ...(out.schedule !== undefined ? { schedule: out.schedule } : {}),
      ...(out.duration !== undefined ? { duration: out.duration } : {}),
      ...(out.purpose !== undefined ? { purpose: out.purpose } : {}),
      ...(out.signedBy !== undefined ? { signedBy: out.signedBy } : {}),
      ...(out.lastGiven !== undefined ? { lastGiven: out.lastGiven } : {}),
      ...(out.whatChanged !== undefined ? { whatChanged: out.whatChanged } : {}),
      ...(out.note !== undefined ? { note: out.note } : {}),
      ...(pharmacyName !== undefined ? { pharmacyName } : {}),
      pages: medPages,
    };
  });

  const facts: DischargePaperFacts = {
    version: PAPER_FACTS_VERSION,
    source: opts.source,
    readAt: opts.readAt,
    medications,
    pharmacies: pharmacies.map((p) => p.out),
    followUps: followUps.map((f) => f.out),
    helpContacts: help.map((h) => h.out),
    otherContacts: others.map((o) => o.out),
    leftOut: count.counts,
  };
  const kept =
    facts.medications.length +
    facts.pharmacies.length +
    facts.followUps.length +
    facts.helpContacts.length +
    facts.otherContacts.length;
  return kept > 0 ? facts : null;
}

/** Counts for the one `paper_facts.read` log line: kept per list and left out in total. Never a value. */
export function paperFactsCounts(facts: DischargePaperFacts | null): Record<string, number> {
  const leftOut = facts ? Object.values(facts.leftOut).reduce((s, n) => s + n, 0) : 0;
  return {
    medications: facts?.medications.length ?? 0,
    stopMedications: facts?.medications.filter((m) => m.action === 'stop').length ?? 0,
    pharmacies: facts?.pharmacies.length ?? 0,
    followUps: facts?.followUps.length ?? 0,
    helpContacts: facts?.helpContacts.length ?? 0,
    otherContacts: facts?.otherContacts.length ?? 0,
    leftOut,
    trapPhones: facts?.leftOut.trapPhone ?? 0,
  };
}
