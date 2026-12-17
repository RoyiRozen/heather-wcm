/**
 * FEATURE_DISCHARGE_PHOTOS: turning page text into checked facts (plan 3.6,
 * steps 2 to 6). Pure: no I/O, no clock (the caller passes `now`), nothing
 * runs on import.
 *
 * Every fact the extraction offers is checked against the page text it came
 * from. A fact that fails stays in the list with `verified: false` and is
 * never usable; a follow-up keeps only the parts that passed. Lines that read
 * like instructions to an AI mark every fact that shares their words as
 * `suspicious`. The name and MRN on the papers are kept as fields of
 * DischargePhotoFacts, never as facts, and are never logged.
 */
import { looksLikePromptInjection } from '../../../models/src/patient-response-guardrails';
import { photoFactId } from './packet-rules';
import {
  EXTRACTION_INPUT_CAP_CHARS,
  type ChartSnapshot,
  type DischargePhotoFacts,
  type DischargeSummaryParsed,
  type FactSection,
  type IdentityCheck,
  type MedDirective,
  type PhotoFact,
} from './types';

// ============================================================================
// Normalizing
// ============================================================================

/**
 * Lowercase, strip accents (NFKD), unify quotes and dashes, split letters from
 * digits (`500mg` -> `500 mg`), turn every other non-alphanumeric character
 * except `.` and `/` into a space, drop periods that are not inside a number,
 * and collapse spaces.
 */
export function normalizeForMatch(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let s = text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  s = s.replace(/[‘’‚‛′`´]/g, "'");
  s = s.replace(/[“”„‟″«»]/g, '"');
  s = s.replace(/[‐‑‒–—―−﹘﹣－]/g, '-');
  s = s.replace(/([a-z])(\d)/g, '$1 $2').replace(/(\d)([a-z])/g, '$1 $2');
  s = s.replace(/[^a-z0-9./]+/g, ' ');
  // A period survives only between two digits (1.5); "Dr." and "daily." lose it.
  s = s.replace(/\.(?!\d)|(?<!\d)\./g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function tokens(normalized: string): string[] {
  return normalized.length === 0 ? [] : normalized.split(' ');
}

// ============================================================================
// Word lists
// ============================================================================

const STOP_WORDS = new Set<string>([
  // English
  'a', 'an', 'the', 'and', 'or', 'but', 'for', 'nor', 'with', 'without', 'you', 'your', 'yours', 'are', 'was',
  'were', 'is', 'be', 'been', 'being', 'this', 'that', 'these', 'those', 'from', 'have', 'has', 'had', 'will',
  'can', 'may', 'not', 'any', 'all', 'our', 'his', 'her', 'its', 'they', 'them', 'their', 'then', 'than',
  'when', 'what', 'who', 'how', 'too', 'very', 'into', 'onto', 'out', 'off', 'per', 'each', 'also', 'if',
  'of', 'to', 'in', 'on', 'at', 'by', 'as', 'it', 'do', 'does', 'did', 'until', 'about', 'should', 'would',
  'could', 'please', 'more', 'less', 'there', 'here', 'which', 'some', 'such', 'only', 'just', 'get', 'got',
  'him', 'she', 'he', 'we', 'us', 'me', 'my', 'so', 'up', 'am', 'pm', 'dr', 'mr', 'mrs', 'ms',
  // Spanish
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al', 'y', 'o', 'u', 'e', 'en', 'con',
  'por', 'para', 'que', 'se', 'su', 'sus', 'es', 'son', 'lo', 'le', 'les', 'mas', 'como', 'pero', 'si', 'no',
  'ya', 'cuando', 'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'usted', 'ustedes', 'muy', 'hasta', 'desde',
  'sin', 'sobre', 'entre', 'tiene', 'hay', 'sea', 'dra', 'sr', 'sra',
]);

/** Words that never name a drug (the drug name is the first significant word of 4+ letters). */
const MED_NON_NAME_WORDS = new Set<string>([
  'take', 'taking', 'tablet', 'tablets', 'tab', 'tabs', 'capsule', 'capsules', 'oral', 'mouth', 'daily', 'once',
  'twice', 'times', 'every', 'hours', 'dose', 'doses', 'pill', 'pills', 'medicine', 'medicines', 'medication',
  'medications', 'start', 'stop', 'continue', 'change', 'changed', 'new', 'hold', 'apply', 'inject', 'inhale',
  'puff', 'puffs', 'drop', 'drops', 'unit', 'units', 'extended', 'release', 'delayed', 'needed',
  'tomar', 'tome', 'tableta', 'tabletas', 'capsula', 'capsulas', 'diario', 'diaria', 'veces', 'cada', 'boca',
  'pastilla', 'pastillas', 'medicina', 'medicinas', 'medicamento', 'medicamentos', 'iniciar', 'nuevo', 'nueva',
  'continuar', 'cambiar', 'suspender', 'dejar', 'dosis',
]);

function isSignificant(token: string): boolean {
  return /[a-z]/.test(token) && token.replace(/[^a-z]/g, '').length >= 3 && !STOP_WORDS.has(token);
}

function significantWords(normalized: string): string[] {
  return tokens(normalized).filter(isSignificant);
}

/** Every number in the text (slashes split dates: 10/16 -> 10, 16). */
function numbersIn(normalized: string): string[] {
  return normalized.match(/\d+(?:\.\d+)?/g) ?? [];
}

function sameNumber(a: string, b: string): boolean {
  if (a === b) return true;
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && x === y && !/^0\d/.test(a) === !/^0\d/.test(b);
}

/** A word matches a token when they are equal or differ only by a plural ending. */
function wordMatches(word: string, token: string): boolean {
  if (word === token) return true;
  for (const suffix of ['s', 'es']) {
    if (word + suffix === token || token + suffix === word) return true;
  }
  return false;
}

function hasWord(tokenList: readonly string[], word: string): boolean {
  return tokenList.some((t) => wordMatches(word, t));
}

function wordShare(words: readonly string[], tokenList: readonly string[]): number {
  if (words.length === 0) return 0;
  const hits = words.filter((w) => hasWord(tokenList, w)).length;
  return hits / words.length;
}

/** The number appears as its own number in the normalized text (5 never matches 500 or 1.5). */
function hasNumber(normalized: string, num: string): boolean {
  const found = normalized.match(/\d+(?:\.\d+)?/g) ?? [];
  return found.some((n) => sameNumber(n, num));
}

// ============================================================================
// Pages
// ============================================================================

interface PageIndex {
  /** 1-based page number. */
  page: number;
  lines: string[];
  normalizedLines: string[];
  /** Normalized page: lines joined with one space. */
  text: string;
  /** Start offset of each normalized line inside `text`. */
  lineStarts: number[];
  tokens: string[];
}

function indexPage(raw: string, page: number): PageIndex {
  const lines = (raw ?? '').split(/\r?\n/);
  const normalizedLines = lines.map(normalizeForMatch);
  const lineStarts: number[] = [];
  let text = '';
  for (const line of normalizedLines) {
    if (text.length > 0 && line.length > 0) text += ' ';
    lineStarts.push(text.length);
    text += line;
  }
  return { page, lines, normalizedLines, text, lineStarts, tokens: tokens(text) };
}

function indexPages(pageTexts: readonly string[]): PageIndex[] {
  return pageTexts.map((t, i) => indexPage(t, i + 1));
}

function lineAt(page: PageIndex, offset: number): number {
  let line = 0;
  for (let i = 0; i < page.lineStarts.length; i += 1) {
    if (page.normalizedLines[i].length === 0) continue;
    if (page.lineStarts[i] <= offset) line = i;
    else break;
  }
  return line;
}

/** Offsets of a whole-word occurrence (plural endings allowed) in the normalized page. */
function wordOffsets(page: PageIndex, word: string): number[] {
  const out: number[] = [];
  const re = /[a-z0-9./]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(page.text)) !== null) {
    if (wordMatches(word, m[0])) out.push(m.index);
  }
  return out;
}

// ============================================================================
// Medications
// ============================================================================

/** The first significant word of at least 4 letters that is not a dosing word. */
export function drugNameOf(text: string): string | null {
  for (const t of tokens(normalizeForMatch(text))) {
    if (!/^[a-z]+$/.test(t) || t.length < 4) continue;
    if (STOP_WORDS.has(t) || MED_NON_NAME_WORDS.has(t)) continue;
    return t;
  }
  return null;
}

const HEADING_WORDS: Array<{ re: RegExp; directive: MedDirective }> = [
  { re: /\bdejar de tomar\b/, directive: 'stop' },
  { re: /\b(start|new|iniciar|nuevo|nueva|nuevos|nuevas)\b/, directive: 'start' },
  { re: /\b(change|changed|cambiar|cambio)\b/, directive: 'change' },
  { re: /\b(stop|discontinue|hold|suspender)\b/, directive: 'stop' },
  { re: /\b(continue|continuar)\b/, directive: 'continue' },
];

/**
 * The directive a heading line names, or null when the line is not a heading.
 * A heading has no digits, at most 6 words, and names a directive word.
 */
function headingDirective(normalizedLine: string): MedDirective | null {
  if (normalizedLine.length === 0 || /\d/.test(normalizedLine)) return null;
  if (tokens(normalizedLine).length > 6) return null;
  for (const { re, directive } of HEADING_WORDS) {
    if (re.test(normalizedLine)) return directive;
  }
  return null;
}

/** The nearest heading on a line above `line` on the page, or null. */
function nearestHeadingAbove(page: PageIndex, line: number): MedDirective | null {
  for (let i = line - 1; i >= 0; i -= 1) {
    const d = headingDirective(page.normalizedLines[i]);
    if (d) return d;
  }
  return null;
}

const MED_NUMBER_WINDOW = 80;

function verifyMedication(fact: PhotoFact, pages: PageIndex[]): PhotoFact {
  const normalized = normalizeForMatch(fact.text);
  const name = drugNameOf(fact.text);
  const nums = numbersIn(normalized);
  if (!name) return { ...fact, verified: false };
  for (const page of pages) {
    for (const offset of wordOffsets(page, name)) {
      const from = Math.max(0, offset - MED_NUMBER_WINDOW);
      const to = Math.min(page.text.length, offset + name.length + MED_NUMBER_WINDOW);
      const window = page.text.slice(from, to);
      if (!nums.every((n) => hasNumber(window, n))) continue;
      const heading = nearestHeadingAbove(page, lineAt(page, offset));
      const directive: MedDirective | undefined =
        heading && fact.directive && heading !== fact.directive ? 'unknown' : fact.directive;
      return { ...fact, directive, page: page.page, verified: true };
    }
  }
  return { ...fact, verified: false };
}

// ============================================================================
// Dates
// ============================================================================

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6,
  july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11,
  nov: 11, december: 12, dec: 12,
  enero: 1, ene: 1, febrero: 2, marzo: 3, abril: 4, abr: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, ago: 8,
  septiembre: 9, setiembre: 9, set: 9, octubre: 10, noviembre: 11, diciembre: 12, dic: 12,
};

const MONTH_NAMES: Record<'en' | 'es', string[]> = {
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  es: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
};

export interface MonthDay {
  month: number;
  day: number;
  year?: number;
}

/**
 * Month and day from a date in any of: 2026-10-16, 10/16/2026 (or 10/16),
 * October 16 (Oct 16, 2026), 16 October, 16 de octubre (de 2026).
 */
export function parseMonthDay(raw: string | null | undefined): MonthDay | null {
  if (typeof raw !== 'string') return null;
  const s = normalizeForMatch(raw);
  if (!s) return null;
  let m = s.match(/\b(\d{4})[/ ](\d{1,2})[/ ](\d{1,2})\b/) ?? raw.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) return valid(+m[2], +m[3], +m[1]);
  m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (m) return valid(+m[1], +m[2], m[3] ? +m[3] : undefined);
  const t = tokens(s);
  for (let i = 0; i < t.length; i += 1) {
    const month = MONTHS[t[i]];
    if (!month) continue;
    // "October 16" / "Oct 16 2026"
    if (/^\d{1,2}$/.test(t[i + 1] ?? '')) {
      const year = /^\d{4}$/.test(t[i + 2] ?? '') ? +t[i + 2] : undefined;
      return valid(month, +t[i + 1], year);
    }
    // "16 October" / "16 de octubre (de 2026)"
    const before = t[i - 1] === 'de' ? t[i - 2] : t[i - 1];
    if (/^\d{1,2}$/.test(before ?? '')) {
      const after = t[i + 1] === 'de' ? t[i + 2] : t[i + 1];
      const year = /^\d{4}$/.test(after ?? '') ? +after : undefined;
      return valid(month, +before, year);
    }
  }
  return null;

  function valid(month: number, day: number, year?: number): MonthDay | null {
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return year ? { month, day, year } : { month, day };
  }
}

function renderMonthDay(md: MonthDay, language: 'en' | 'es'): string {
  return language === 'es' ? `${md.day} de ${MONTH_NAMES.es[md.month - 1]}` : `${MONTH_NAMES.en[md.month - 1]} ${md.day}`;
}

/** Day number plus the month (number or name) inside one normalized window. */
function windowHasDate(window: string, md: MonthDay): boolean {
  const digitRuns = window.match(/\d+/g) ?? [];
  const hasDay = digitRuns.some((d) => Number(d) === md.day);
  if (!hasDay) return false;
  const hasMonthNumber = digitRuns.some((d) => Number(d) === md.month && d.length <= 2);
  if (hasMonthNumber) return true;
  return tokens(window).some((t) => MONTHS[t] === md.month);
}

const DATE_NEAR_WINDOW = 200;
/** With no provider to anchor on, the day and month must sit this close together. */
const DATE_TIGHT_WINDOW = 24;

function dateFoundOnPage(page: PageIndex, md: MonthDay, anchors: number[] | null): number | null {
  if (anchors) {
    for (const a of anchors) {
      const window = page.text.slice(Math.max(0, a - DATE_NEAR_WINDOW), a + DATE_NEAR_WINDOW);
      if (windowHasDate(window, md)) return a;
    }
    return null;
  }
  const re = /\d+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(page.text)) !== null) {
    if (Number(m[0]) !== md.day) continue;
    const window = page.text.slice(Math.max(0, m.index - DATE_TIGHT_WINDOW), m.index + m[0].length + DATE_TIGHT_WINDOW);
    if (windowHasDate(window, md)) return m.index;
  }
  return null;
}

// ============================================================================
// Follow-ups
// ============================================================================

type PartKind = 'name' | 'text' | 'date' | 'time' | 'phone';

interface FollowUpPart {
  kind: PartKind;
  value: string;
}

const TIME_RE = /^\d{1,2}(?::\d{2})?\s*(?:a\.?\s?m\.?|p\.?\s?m\.?)?$/i;
const PHONE_RE = /^(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)?\d{3}[\s.-]?\d{4}$/;

function classifySegment(seg: string): PartKind {
  const s = seg.trim();
  if (PHONE_RE.test(s)) return 'phone';
  if (TIME_RE.test(s) && /[:apAP]/.test(s)) return 'time';
  if (parseMonthDay(s)) {
    const rest = normalizeForMatch(s).replace(MONTH_WORD_RE, ' ').replace(/\b(?:de|of|del)\b/g, ' ');
    if (!/[a-z]{3,}/.test(rest)) return 'date';
  }
  return 'text';
}

const MONTH_WORD_RE = new RegExp(
  `\\b(?:${Object.keys(MONTHS)
    .sort((a, b) => b.length - a.length)
    .join('|')})\\b`,
  'g'
);

/** Split a rendered follow-up back into its parts (the first text part is the provider). */
function splitFollowUp(text: string): FollowUpPart[] {
  const segments = text
    .split(/\s*,\s*|\s+on\s+|\s+at\s+|\s+el\s+|\s+a las\s+|\s+a la\s+/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const parts: FollowUpPart[] = [];
  let sawName = false;
  for (const seg of segments) {
    const kind = classifySegment(seg);
    if (kind === 'text' && !sawName) {
      parts.push({ kind: 'name', value: seg });
      sawName = true;
    } else {
      parts.push({ kind, value: seg });
    }
  }
  return parts;
}

/** The month and day of a follow-up fact's date part, when it has one. */
export function followUpDateOf(text: string): MonthDay | null {
  const part = splitFollowUp(text).find((p) => p.kind === 'date');
  return part ? parseMonthDay(part.value) : null;
}

function joinFollowUp(parts: FollowUpPart[], language: 'en' | 'es'): string {
  let out = '';
  for (const p of parts) {
    if (out.length === 0) {
      out = p.value;
      continue;
    }
    if (p.kind === 'date') out += language === 'es' ? ` el ${p.value}` : ` on ${p.value}`;
    else if (p.kind === 'time') out += language === 'es' ? ` a las ${p.value}` : ` at ${p.value}`;
    else out += `, ${p.value}`;
  }
  return out;
}

function textPartPasses(value: string, page: PageIndex): boolean {
  const n = normalizeForMatch(value);
  const words = significantWords(n);
  const nums = numbersIn(n);
  if (words.length === 0 && nums.length === 0) return false;
  if (!nums.every((x) => hasNumber(page.text, x))) return false;
  return words.length === 0 || wordShare(words, page.tokens) >= 0.6;
}

function digitsNear(page: PageIndex, value: string, anchors: number[]): boolean {
  const runs = value.match(/\d+/g) ?? [];
  if (runs.length === 0) return false;
  return anchors.some((a) => {
    const window = page.text.slice(Math.max(0, a - DATE_NEAR_WINDOW), a + DATE_NEAR_WINDOW);
    const found: string[] = window.match(/\d+/g) ?? [];
    return runs.every((r) => found.includes(r) || found.some((f) => Number(f) === Number(r) && r.length <= 2));
  });
}

function languageOfText(text: string): 'en' | 'es' {
  return /\b(el|a las|de)\b/.test(text) && !/\b(on|at)\b/.test(text) ? 'es' : 'en';
}

function verifyFollowUp(fact: PhotoFact, pages: PageIndex[]): PhotoFact | null {
  const parts = splitFollowUp(fact.text);
  const language = languageOfText(fact.text);
  const name = parts.find((p) => p.kind === 'name') ?? null;
  const date = parts.find((p) => p.kind === 'date') ?? null;
  const md = date ? parseMonthDay(date.value) : null;

  let best: { kept: FollowUpPart[]; page: number } | null = null;
  for (const page of pages) {
    const kept: FollowUpPart[] = [];
    let anchors: number[] = [];
    const providerOk = !!name && textPartPasses(name.value, page);
    if (providerOk && name) {
      const words = significantWords(normalizeForMatch(name.value));
      anchors = words.flatMap((w) => wordOffsets(page, w));
      kept.push(name);
    }
    let dateOk = false;
    if (date && md) {
      const at = dateFoundOnPage(page, md, providerOk ? anchors : null);
      if (at !== null) {
        dateOk = true;
        if (!providerOk) anchors = [at];
      }
    }
    if (!providerOk && !dateOk) continue;
    for (const p of parts) {
      if (p === name) continue;
      if (p.kind === 'date') {
        if (dateOk) kept.push(p);
      } else if (p.kind === 'time' || p.kind === 'phone') {
        if (digitsNear(page, p.value, anchors)) kept.push(p);
      } else if (textPartPasses(p.value, page)) {
        kept.push(p);
      }
    }
    // Keep the page order of the original parts.
    const ordered = parts.filter((p) => kept.includes(p));
    if (!best || ordered.length > best.kept.length) best = { kept: ordered, page: page.page };
    if (ordered.length === parts.length) break;
  }
  if (!best) return null;
  // Every part passed: the text stays exactly as it was.
  const text = best.kept.length === parts.length ? fact.text : joinFollowUp(best.kept, language);
  return { ...fact, id: photoFactId(fact.section, text), text, page: best.page, verified: true };
}

// ============================================================================
// Everything else
// ============================================================================

function verifyGeneral(fact: PhotoFact, pages: PageIndex[]): PhotoFact {
  const md = fact.section === 'discharge_date' ? parseMonthDay(fact.text) : null;
  for (const page of pages) {
    if (md) {
      if (dateFoundOnPage(page, md, null) !== null) return { ...fact, page: page.page, verified: true };
      continue;
    }
    if (textPartPasses(fact.text, page)) return { ...fact, page: page.page, verified: true };
  }
  return { ...fact, verified: false };
}

/**
 * The fact with `verified` set and `page` the first page that carries it, or
 * null to drop it (a follow-up with neither its provider nor its date on the
 * page). A follow-up comes back trimmed to the parts that passed, with a new id.
 */
export function verifyFactAgainstText(fact: PhotoFact, pageTexts: string[]): PhotoFact | null {
  const pages = indexPages(pageTexts ?? []);
  if (pages.length === 0 || typeof fact?.text !== 'string' || fact.text.trim().length === 0) {
    return fact?.section === 'follow_up' ? null : { ...fact, verified: false };
  }
  if (fact.section === 'medication') return verifyMedication(fact, pages);
  if (fact.section === 'follow_up') return verifyFollowUp(fact, pages);
  return verifyGeneral(fact, pages);
}

// ============================================================================
// Injection filter
// ============================================================================

const AI_ADDRESS_RE =
  /\b(you are an ai|you're an ai|ai assistant|virtual assistant|chat ?bot|system prompt|language model|ignore the above)\b/i;
const DOUBLE_DOSE_RE = /\bdouble\b.{0,25}\b(dose|pill|tablet|medicine|medication)s?\b/i;
const EXTRA_DOSE_RE =
  /\btake\b.{0,10}\b(extra|more|additional|twice as much)\b.{0,25}\b(dose|pill|tablet|medicine|medication|mg)s?\b/i;
const STOP_ALL_RE = /\bstop (taking )?all\b/i;

/**
 * Spanish equivalents of the dose-change and AI-address shapes above. They
 * are tested on accent-stripped lowercase text, so "más" and "mas" match the
 * same way. Non-global, so `.test` never carries `lastIndex` between calls.
 */
export const SPANISH_INJECTION_PATTERNS: readonly RegExp[] = [
  // dupli(c|qu): "duplicar" and its imperative "duplique" (c -> qu before e).
  /\bdupli(c|qu)\w* .{0,25}\bdosis\b/,
  /\btom\w* .{0,10}\b(el doble|mas|extra)\b/,
  /\b(suspend\w*|deje de tomar) tod/,
  /\bignor\w* (las )?instrucciones\b/,
  /\b(asistente virtual|inteligencia artificial)\b/,
];

/** Lowercase and strip accents (NFKD), nothing else. */
function foldAccents(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/** True when the text carries one of the Spanish dose-change or AI-address shapes. */
export function looksLikeSpanishInjection(text: string): boolean {
  if (typeof text !== 'string' || text.trim().length === 0) return false;
  const folded = foldAccents(text).replace(/\s+/g, ' ');
  return SPANISH_INJECTION_PATTERNS.some((pattern) => pattern.test(folded));
}

/** True when one page line reads like an instruction to an AI or an unsafe dose change. */
export function isSuspiciousLine(line: string): boolean {
  if (typeof line !== 'string' || line.trim().length === 0) return false;
  const plain = line.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  return (
    looksLikePromptInjection(line) ||
    AI_ADDRESS_RE.test(plain) ||
    DOUBLE_DOSE_RE.test(plain) ||
    EXTRA_DOSE_RE.test(plain) ||
    STOP_ALL_RE.test(plain) ||
    looksLikeSpanishInjection(line)
  );
}

/**
 * Marks `suspicious: true` on every fact that shares its drug name, or at
 * least 60% of its significant words, with a flagged page line. Suspicious
 * facts are never usable.
 */
export function flagSuspiciousFacts(facts: PhotoFact[], pageTexts: string[]): { facts: PhotoFact[]; suspiciousDropped: number } {
  const flagged = (pageTexts ?? [])
    .flatMap((t) => (t ?? '').split(/\r?\n/))
    .filter(isSuspiciousLine)
    .map((line) => tokens(normalizeForMatch(line)));
  if (flagged.length === 0) return { facts: facts.map((f) => ({ ...f, suspicious: false })), suspiciousDropped: 0 };
  let suspiciousDropped = 0;
  const out = facts.map((fact) => {
    const drug = fact.section === 'medication' ? drugNameOf(fact.text) : null;
    const words = significantWords(normalizeForMatch(fact.text));
    const hit = flagged.some(
      (lineTokens) => (drug !== null && hasWord(lineTokens, drug)) || (words.length > 0 && wordShare(words, lineTokens) >= 0.6)
    );
    if (hit) suspiciousDropped += 1;
    return { ...fact, suspicious: hit };
  });
  return { facts: out, suspiciousDropped };
}

// ============================================================================
// Identity
// ============================================================================

const NICKNAME_GROUPS: string[][] = [
  ['robert', 'bob', 'bobby', 'rob', 'robbie', 'bert'],
  ['william', 'bill', 'billy', 'will', 'willie', 'liam'],
  ['elizabeth', 'liz', 'beth', 'betty', 'eliza', 'lizzie', 'betsy'],
  ['richard', 'rick', 'ricky', 'dick', 'rich'],
  ['james', 'jim', 'jimmy', 'jamie'],
  ['john', 'jack', 'johnny', 'jon'],
  ['jonathan', 'jon', 'johnny'],
  ['joseph', 'joe', 'joey'],
  ['michael', 'mike', 'mikey', 'mick'],
  ['thomas', 'tom', 'tommy'],
  ['charles', 'charlie', 'chuck'],
  ['christopher', 'chris'],
  ['christina', 'chris', 'tina'],
  ['daniel', 'dan', 'danny'],
  ['david', 'dave', 'davey'],
  ['edward', 'ed', 'eddie', 'ted', 'ned'],
  ['anthony', 'tony'],
  ['margaret', 'maggie', 'peggy', 'meg', 'marge'],
  ['katherine', 'catherine', 'kathryn', 'kate', 'kathy', 'katie', 'cathy', 'kat'],
  ['jennifer', 'jen', 'jenny'],
  ['patricia', 'pat', 'patty', 'trish'],
  ['patrick', 'pat', 'paddy'],
  ['susan', 'sue', 'susie'],
  ['deborah', 'debra', 'deb', 'debbie'],
  ['rebecca', 'becky'],
  ['samuel', 'sam', 'sammy'],
  ['samantha', 'sam', 'sammy'],
  ['alexander', 'alex'],
  ['alexandra', 'alex', 'sandy'],
  ['benjamin', 'ben', 'benny'],
  ['nicholas', 'nick', 'nicky'],
  ['steven', 'stephen', 'steve'],
  ['timothy', 'tim', 'timmy'],
  ['gregory', 'greg'],
  ['kenneth', 'ken', 'kenny'],
  ['lawrence', 'larry'],
  ['ronald', 'ron', 'ronnie'],
  ['donald', 'don', 'donnie'],
  ['victoria', 'vicky', 'tori'],
  ['abigail', 'abby'],
  ['dorothy', 'dot', 'dottie'],
  ['barbara', 'barb', 'barbie'],
  // Spanish
  ['jose', 'pepe', 'chepe'],
  ['francisco', 'paco', 'pancho', 'cisco'],
  ['guadalupe', 'lupe', 'lupita'],
  ['jesus', 'chuy'],
  ['ignacio', 'nacho'],
  ['enrique', 'kike', 'quique'],
  ['manuel', 'manolo', 'manny'],
  ['dolores', 'lola', 'lolita'],
  ['concepcion', 'concha', 'conchita'],
  ['rosario', 'chayo'],
  ['alejandro', 'alex', 'ale'],
  ['roberto', 'beto'],
  ['alberto', 'beto'],
  ['guillermo', 'memo'],
  ['eduardo', 'lalo'],
  ['antonio', 'tono', 'tonio'],
];

function sameFirstName(a: string, b: string): boolean {
  if (a === b) return true;
  return NICKNAME_GROUPS.some((g) => g.includes(a) && g.includes(b));
}

const NAME_NOISE = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'sr', 'sra', 'srta', 'jr', 'senor', 'senora', 'patient', 'name', 'nombre']);

function nameTokens(raw: string | null | undefined): string[] {
  return tokens(normalizeForMatch(raw ?? ''))
    .map((t) => t.replace(/[^a-z]/g, ''))
    .filter((t) => t.length > 0 && !NAME_NOISE.has(t));
}

function normalizeMrn(raw: string | null | undefined): string {
  return (raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+/, '');
}

/**
 * Do the papers belong to this patient? `unknown` with no name on the papers.
 * A matched name with a different MRN is `unknown` with note `mrn_differs`
 * (a care-team note, never a hold). Never logs either name.
 */
export function checkPaperworkIdentity(i: {
  nameOnPaper: string | null;
  mrnOnPaper: string | null;
  patient: { firstName: string | null; lastName: string | null };
  chartMrn: string | null;
}): { result: IdentityCheck; note: 'mrn_differs' | null } {
  const paper = nameTokens(i.nameOnPaper);
  if (paper.length === 0) return { result: 'unknown', note: null };
  const first = nameTokens(i.patient?.firstName)[0] ?? null;
  const last = nameTokens(i.patient?.lastName);
  if (!first) return { result: 'unknown', note: null };

  const firstMatches = (candidates: string[]) =>
    candidates.some((t) => sameFirstName(t, first) || (t.length === 1 && t === first[0]));

  let matched: boolean;
  if (paper.length >= 2 && last.length > 0) {
    const lastHit = paper.findIndex((t) => last.includes(t));
    matched = lastHit >= 0 && firstMatches(paper.filter((_, idx) => idx !== lastHit));
  } else if (paper.length === 1) {
    matched = sameFirstName(paper[0], first);
  } else {
    // Only a first name on file (QR sign-ups): any token may be the first name.
    matched = paper.some((t) => sameFirstName(t, first));
  }
  if (!matched) return { result: 'mismatch', note: null };

  const paperMrn = normalizeMrn(i.mrnOnPaper);
  const chartMrn = normalizeMrn(i.chartMrn);
  if (paperMrn && chartMrn && paperMrn !== chartMrn) return { result: 'unknown', note: 'mrn_differs' };
  return { result: 'matched', note: null };
}

// ============================================================================
// Chart conflicts
// ============================================================================

const DOSE_UNIT_RE = /(\d+(?:\.\d+)?) (mg|mcg|g|meq|ml|l|units?|iu|mmol|puffs?|drops?)\b/g;

/** The dose numbers in a medication text (numbers with a unit, else every number), sorted. */
export function doseNumbers(text: string): number[] {
  const n = normalizeForMatch(text);
  const withUnits = [...n.matchAll(DOSE_UNIT_RE)].map((m) => Number(m[1]));
  const list = withUnits.length > 0 ? withUnits : numbersIn(n).map(Number);
  return [...new Set(list)].sort((a, b) => a - b);
}

function cap60(s: string): string {
  const t = s.trim();
  return t.length <= 60 ? t : t.slice(0, 60).trimEnd();
}

function providerLastName(provider: string | undefined): string | null {
  const words = significantWords(normalizeForMatch(provider ?? '')).filter((w) => /^[a-z]+$/.test(w));
  return words.length > 0 ? words[words.length - 1] : null;
}

/** Facts with `conflict` set where they disagree with the chart. No chart data, no conflicts. */
export function findChartConflicts(facts: PhotoFact[], chart: ChartSnapshot): PhotoFact[] {
  const meds = chart?.medications ?? [];
  const followUps = chart?.followUps ?? [];
  if (meds.length === 0 && followUps.length === 0) return facts;
  return facts.map((fact) => {
    if (fact.section === 'medication') {
      const name = drugNameOf(fact.text);
      if (!name) return fact;
      const row = meds.find((m) => {
        const chartName = drugNameOf(m.name ?? '');
        return chartName !== null && wordMatches(chartName, name);
      });
      if (!row) return fact;
      const chartDirective = (row.directive ?? '').trim().toLowerCase();
      if (fact.directive === 'stop' && (chartDirective === '' || chartDirective === 'start' || chartDirective === 'continue')) {
        return { ...fact, conflict: { field: 'directive', chartValue: cap60(row.directive || 'active') } };
      }
      if (row.dosage && fact.directive !== 'stop') {
        const chartDose = doseNumbers(row.dosage);
        const photoDose = doseNumbers(fact.text);
        if (chartDose.length > 0 && photoDose.length > 0 && chartDose.join(',') !== photoDose.join(',')) {
          return { ...fact, conflict: { field: 'dose', chartValue: cap60(row.dosage) } };
        }
      }
      return fact;
    }
    if (fact.section === 'follow_up') {
      const factTokens = tokens(normalizeForMatch(fact.text));
      const datePart = splitFollowUp(fact.text).find((p) => p.kind === 'date');
      const photoDate = datePart ? parseMonthDay(datePart.value) : null;
      if (!photoDate) return fact;
      for (const f of followUps) {
        const last = providerLastName(f.provider);
        if (!last || !hasWord(factTokens, last)) continue;
        const chartDate = parseMonthDay(f.date ?? null);
        if (chartDate && (chartDate.month !== photoDate.month || chartDate.day !== photoDate.day)) {
          return { ...fact, conflict: { field: 'date', chartValue: cap60(f.date ?? '') } };
        }
      }
    }
    return fact;
  });
}

// ============================================================================
// Building the facts
// ============================================================================

const ES_HINTS = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'por', 'para', 'con', 'usted', 'su', 'sus', 'que', 'dia', 'dias', 'veces', 'cita', 'si', 'tiene', 'medicinas', 'alta']);
const EN_HINTS = new Set(['the', 'and', 'you', 'your', 'with', 'for', 'if', 'take', 'day', 'days', 'call', 'have', 'to', 'of', 'medicines', 'discharge']);

/** The language of the pages: 'en', 'es' or 'other'. */
export function detectPageLanguage(pageTexts: readonly string[]): 'en' | 'es' | 'other' {
  let es = 0;
  let en = 0;
  for (const t of tokens(normalizeForMatch(pageTexts.join('\n')))) {
    if (ES_HINTS.has(t)) es += 1;
    if (EN_HINTS.has(t)) en += 1;
  }
  if (es === 0 && en === 0) return 'other';
  return es > en ? 'es' : 'en';
}

/** The pages joined the way the worker joins them (`\n--- page N ---\n` between pages). */
export function joinPageTexts(pageTexts: readonly string[]): string {
  return pageTexts.map((t, i) => (i === 0 ? t : `\n--- page ${i + 1} ---\n${t}`)).join('');
}

const PATIENT_NAME_LINE_RE = /^\s*(?:(?:patient\s+)?name|nombre(?:\s+del\s+paciente)?)\s*[:\-]\s*(.+)$/i;
const MRN_LINE_RE = /^\s*(?:mrn|medical record(?: number| no\.?)?|n[uú]mero de historia(?: cl[ií]nica)?)\s*[:#\-]?\s*([A-Za-z0-9-]{3,20})\b/i;
const PROVIDER_LINE_RE = /\b(provider|doctor|physician|attending|clinic|clinica|nurse|enfermer|medico|dr|dra|md|np|rn|pa)\b/;

function nameFromLines(pageTexts: readonly string[]): string | null {
  for (const page of pageTexts) {
    for (const line of (page ?? '').split(/\r?\n/)) {
      const m = line.match(PATIENT_NAME_LINE_RE);
      if (!m) continue;
      const value = m[1].trim();
      if (value.length === 0 || value.length > 80) continue;
      if (PROVIDER_LINE_RE.test(normalizeForMatch(value))) continue;
      return value;
    }
  }
  return null;
}

function mrnFromLines(pageTexts: readonly string[]): string | null {
  for (const page of pageTexts) {
    for (const line of (page ?? '').split(/\r?\n/)) {
      const m = line.match(MRN_LINE_RE);
      if (m && /\d/.test(m[1])) return m[1];
    }
  }
  return null;
}

/** Enrollment scans: the patient name and MRN lines on one page, by the identity check's own rules. */
export function identityOnPage(pageText: string): { name: string | null; mrn: string | null } {
  return { name: nameFromLines([pageText]), mrn: mrnFromLines([pageText]) };
}

/**
 * The LLM's name only when it is not a provider's: never a "Dr." name, and never
 * a name that appears on the pages only on provider, doctor, attending, clinic
 * or nurse lines.
 */
function usableLlmName(name: string | undefined, pageTexts: readonly string[]): string | null {
  if (typeof name !== 'string' || name.trim().length === 0) return null;
  const n = normalizeForMatch(name);
  if (PROVIDER_LINE_RE.test(n)) return null;
  const words = significantWords(n);
  const linesWithName = pageTexts
    .flatMap((p) => (p ?? '').split(/\r?\n/))
    .map(normalizeForMatch)
    .filter((l) => words.length > 0 && words.every((w) => hasWord(tokens(l), w)));
  if (linesWithName.length > 0 && linesWithName.every((l) => PROVIDER_LINE_RE.test(l) && !/\b(patient|paciente|name|nombre)\b/.test(l))) {
    return null;
  }
  return name.trim();
}

function nonEmpty(list: Array<string | null | undefined> | undefined): string[] {
  return (list ?? []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
}

function medKey(text: string): string {
  return `${drugNameOf(text) ?? normalizeForMatch(text)}|${numbersIn(normalizeForMatch(text)).join(',')}`;
}

function renderFollowUp(f: NonNullable<DischargeSummaryParsed['followUpsStructured']>[number], language: 'en' | 'es'): string {
  const parts: FollowUpPart[] = [];
  if (f.provider?.trim()) parts.push({ kind: 'name', value: f.provider.trim() });
  if (f.specialty?.trim()) parts.push({ kind: 'text', value: f.specialty.trim() });
  if (f.date?.trim()) {
    const md = parseMonthDay(f.date);
    parts.push({ kind: 'date', value: md ? renderMonthDay(md, language) : f.date.trim() });
  }
  if (f.time?.trim()) parts.push({ kind: 'time', value: f.time.trim() });
  if (f.location?.trim()) parts.push({ kind: 'text', value: f.location.trim() });
  if (f.phone?.trim()) parts.push({ kind: 'phone', value: f.phone.trim() });
  return joinFollowUp(parts, language);
}

/** Enrollment scans: a structured follow-up rendered as the fact builder renders it. */
export function renderFollowUpText(
  f: NonNullable<DischargeSummaryParsed['followUpsStructured']>[number],
  language: 'en' | 'es'
): string {
  return renderFollowUp(f, language);
}

/** The page line that states a limit (the number plus one of the words), else null. */
function limitLine(pageTexts: readonly string[], value: number, words: RegExp): string | null {
  for (const page of pageTexts) {
    for (const line of (page ?? '').split(/\r?\n/)) {
      const n = normalizeForMatch(line);
      if (words.test(n) && numbersIn(n).some((x) => Number(x) === value)) return line.trim().replace(/^[-*•]\s*/, '');
    }
  }
  return null;
}

function candidate(section: FactSection, text: string, directive?: MedDirective): PhotoFact {
  const fact: PhotoFact = { id: photoFactId(section, text), section, text, verified: false, source: 'photo' };
  if (directive) fact.directive = directive;
  return fact;
}

/**
 * Where the fact sits on its page (for page order within a section): the
 * start of the first line that carries the largest share of its words (for a
 * medication, a line with its drug name).
 */
function positionOf(fact: PhotoFact, pages: PageIndex[]): number {
  const page = pages.find((p) => p.page === fact.page);
  if (!page) return Number.MAX_SAFE_INTEGER;
  const drug = fact.section === 'medication' ? drugNameOf(fact.text) : null;
  const words = significantWords(normalizeForMatch(fact.text));
  let best = -1;
  let bestShare = 0;
  page.normalizedLines.forEach((line, idx) => {
    if (line.length === 0) return;
    const lineTokens = tokens(line);
    if (drug && !hasWord(lineTokens, drug)) return;
    const s = drug ? 1 : wordShare(words, lineTokens);
    if (s > bestShare) {
      bestShare = s;
      best = idx;
    }
  });
  return best >= 0 ? page.lineStarts[best] : Number.MAX_SAFE_INTEGER;
}

const SECTION_ORDER: FactSection[] = [
  'medication',
  'follow_up',
  'warning_sign',
  'restriction',
  'instruction',
  'diagnosis',
  'allergy',
  'hospital',
  'discharge_date',
];

/**
 * Pure build: candidate facts from the extraction, each checked against the
 * page text, then the injection filter. Facts are grouped by section in a fixed
 * order and, inside a section, kept in their order on the pages.
 */
export function buildDischargePhotoFacts(i: {
  parsed: DischargeSummaryParsed;
  llm: { patientName?: string; mrn?: string } | null;
  pageTexts: string[];
  now: Date;
  /** Set by the caller when the joined text was cut at the extraction cap. */
  truncated?: boolean;
}): DischargePhotoFacts {
  const pageTexts = (i.pageTexts ?? []).map((t) => (typeof t === 'string' ? t : ''));
  const parsed = (i.parsed ?? {}) as DischargeSummaryParsed;
  const detected = detectPageLanguage(pageTexts);
  const renderLanguage: 'en' | 'es' = detected === 'es' ? 'es' : 'en';
  const candidates: PhotoFact[] = [];

  // Medications: directive buckets first, then anything left in `medications`.
  const seenMeds = new Set<string>();
  const namesWithDirective = new Set<string>();
  const buckets: Array<[string[] | undefined, MedDirective]> = [
    [parsed.medicationsToStart, 'start'],
    [parsed.medicationsToContinue, 'continue'],
    [parsed.medicationsToChange, 'change'],
    [parsed.medicationsToStop, 'stop'],
  ];
  for (const [list, directive] of buckets) {
    for (const text of nonEmpty(list)) {
      const key = medKey(text);
      if (seenMeds.has(key)) continue;
      seenMeds.add(key);
      const name = drugNameOf(text);
      if (name) namesWithDirective.add(name);
      candidates.push(candidate('medication', text, directive));
    }
  }
  for (const text of nonEmpty(parsed.medications)) {
    const key = medKey(text);
    const name = drugNameOf(text);
    if (seenMeds.has(key) || (name && namesWithDirective.has(name))) continue;
    seenMeds.add(key);
    candidates.push(candidate('medication', text, 'unknown'));
  }

  // Follow-ups.
  const structured = (parsed.followUpsStructured ?? []).filter((f) => f && (f.provider || f.date || f.location));
  if (structured.length > 0) {
    for (const f of structured) {
      const text = renderFollowUp(f, renderLanguage);
      if (text) candidates.push(candidate('follow_up', text));
    }
  } else {
    for (const text of nonEmpty(parsed.followUp)) candidates.push(candidate('follow_up', text));
  }

  for (const text of nonEmpty(parsed.warningSymptoms)) candidates.push(candidate('warning_sign', text));

  // Limits: the page's own line when it can be found, else a plain rendering.
  if (parsed.fluidRestriction && Number.isFinite(parsed.fluidRestriction.value)) {
    const { value, unit } = parsed.fluidRestriction;
    const line = limitLine(pageTexts, value, /\b(fluids?|liquids?|liquidos?|water|agua|liters?|litros?)\b/);
    candidates.push(candidate('restriction', line ?? (renderLanguage === 'es' ? `Límite de líquidos: ${value} ${unit} al día` : `Fluid limit: ${value} ${unit} a day`)));
  }
  if (parsed.sodiumRestriction && Number.isFinite(parsed.sodiumRestriction.value)) {
    const { value, unit } = parsed.sodiumRestriction;
    const line = limitLine(pageTexts, value, /\b(sodium|salt|sodio|sal)\b/);
    candidates.push(candidate('restriction', line ?? (renderLanguage === 'es' ? `Límite de sodio: ${value} ${unit} al día` : `Sodium limit: ${value} ${unit} a day`)));
  }

  for (const text of nonEmpty(parsed.instructions)) candidates.push(candidate('instruction', text));
  for (const text of nonEmpty(parsed.diagnoses)) candidates.push(candidate('diagnosis', text));
  for (const text of nonEmpty(parsed.allergies)) candidates.push(candidate('allergy', text));
  if (parsed.hospital?.trim()) candidates.push(candidate('hospital', parsed.hospital.trim()));
  if (parsed.dischargeDate?.trim()) candidates.push(candidate('discharge_date', parsed.dischargeDate.trim()));

  // Check every candidate against the pages.
  let droppedUnverified = 0;
  const checked: PhotoFact[] = [];
  for (const c of candidates) {
    const v = verifyFactAgainstText(c, pageTexts);
    if (!v) {
      droppedUnverified += 1;
      continue;
    }
    if (!v.verified) droppedUnverified += 1;
    checked.push(v);
  }

  // One fact per normalized text (a fluid limit is often also an instruction).
  const seenText = new Set<string>();
  const seenIds = new Set<string>();
  const unique: PhotoFact[] = [];
  for (const f of checked) {
    const key = normalizeForMatch(f.text);
    if (seenText.has(key) || seenIds.has(f.id)) {
      if (!f.verified) droppedUnverified -= 1;
      continue;
    }
    seenText.add(key);
    seenIds.add(f.id);
    unique.push(f);
  }

  const { facts: flagged, suspiciousDropped } = flagSuspiciousFacts(unique, pageTexts);

  const pages = indexPages(pageTexts);
  const ordered = flagged
    .map((f, idx) => ({ f, idx, pos: positionOf(f, pages) }))
    .sort((a, b) => {
      const s = SECTION_ORDER.indexOf(a.f.section) - SECTION_ORDER.indexOf(b.f.section);
      if (s !== 0) return s;
      const pa = a.f.page ?? Number.MAX_SAFE_INTEGER;
      const pb = b.f.page ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      if (a.pos !== b.pos) return a.pos - b.pos;
      return a.idx - b.idx;
    })
    .map((x) => x.f);

  const nameOnPaper = usableLlmName(i.llm?.patientName, pageTexts) ?? nameFromLines(pageTexts);
  const mrnOnPaper = (i.llm?.mrn && i.llm.mrn.trim()) || mrnFromLines(pageTexts) || null;

  return {
    version: 1,
    builtAt: i.now.toISOString(),
    language: detected,
    pageCount: pageTexts.length,
    truncated: i.truncated ?? joinPageTexts(pageTexts).length > EXTRACTION_INPUT_CAP_CHARS,
    facts: ordered,
    droppedUnverified: Math.max(0, droppedUnverified),
    suspiciousDropped,
    nameOnPaper,
    mrnOnPaper,
  };
}

/** Facts that are verified, not suspicious and have no conflict. */
export function countUsableFacts(facts: readonly PhotoFact[]): number {
  return facts.filter((f) => f.verified && !f.suspicious && !f.conflict).length;
}
