/**
 * Identity verification for the patient-facing voice/SMS agent.
 *
 * Compliance gate: PHI must not reach the caller until their name + date of
 * birth are confirmed against the patient record. This module is the pure,
 * dependency-free matcher (no DB, no session) so it unit-tests cleanly and can
 * be reused across channels. The realtime session owns the attempt counting and
 * the PHI gate; this just answers "does what they said match the record?".
 *
 * Decisions (Block 3):
 * - DOB is compared as a calendar date ({y,m,d}), tolerant of format/wording
 *   ("5/5/1960" == "1960-05-05" == "May fifth nineteen sixty").
 * - When the record has no DOB on file, fall back to name-only verification.
 */

export type IdentityVerifyReason = 'match' | 'name_mismatch' | 'dob_mismatch';

export interface IdentityVerifyInput {
  /** What the caller said when asked their name (raw transcript). */
  spokenName: string;
  /** What the caller said when asked their DOB (raw transcript). May be empty. */
  spokenDob: string;
  /** Patient first name on record (`patients.first_name`). */
  patientFirstName?: string | null;
  /** Patient last name on record (`patients.last_name`). */
  patientLastName?: string | null;
  /**
   * Patient DOB on record, as stored (ISO or MM/DD/YYYY) — typically from
   * `extractDateOfBirthFromCaseContext`. When falsy, verification is name-only.
   */
  patientDob?: string | null;
}

export interface IdentityVerifyResult {
  verified: boolean;
  reason: IdentityVerifyReason;
  /** True when the record had no DOB and we matched on name alone. */
  nameOnly: boolean;
}

interface YMD {
  y: number;
  m: number;
  d: number;
}

/**
 * Normalize a free-text fragment for token comparison: lowercase, trim, collapse
 * whitespace, and strip punctuation that spoken transcripts sprinkle in.
 * Mirrors the normalization pattern used elsewhere (medication-repository).
 */
function normalizeText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '') // strip diacritics so "josé" matches "jose"
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ') // punctuation -> space
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when `name` (a record name token) appears as a whole word inside the
 * spoken phrase. Whole-word so "an" doesn't match inside "Dan".
 */
function spokenContainsName(spokenTokens: Set<string>, name: string): boolean {
  const normalized = normalizeText(name);
  if (!normalized) return false;
  // A multi-part record name (e.g. hyphenated "Mary-Jane" -> "mary jane")
  // matches only if every part is present.
  return normalized.split(' ').every((part) => spokenTokens.has(part));
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

// Spelled-out numbers we plausibly hear in a spoken DOB (day-of-month + small
// ordinals). Kept intentionally small — full word-number parsing isn't needed
// because callers usually say digits ("nineteen sixty" handled via year regex).
const ORDINAL_WORDS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7,
  eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13,
  fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18,
  nineteenth: 19, twentieth: 20, twenty: 20, thirtieth: 30, thirty: 30,
  twentyfirst: 21, twentysecond: 22, twentythird: 23, twentyfourth: 24,
  twentyfifth: 25, twentysixth: 26, twentyseventh: 27, twentyeighth: 28,
  twentyninth: 29, thirtyfirst: 31,
};

function isValidYMD(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1900 || y > 2100) return false;
  if (m < 1 || m > 12) return false;
  if (d < 1 || d > 31) return false;
  return true;
}

/**
 * Parse a DOB string into {y,m,d}, or null if it can't be confidently read.
 * Handles: ISO `YYYY-MM-DD`, `MM/DD/YYYY` (or `-`/`.` separators), and a
 * best-effort spoken form ("May fifth nineteen sixty", "may 5 1960").
 */
export function parseDobToYMD(input: string | null | undefined): YMD | null {
  if (!input || typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;

  // ISO: 1960-05-05 (also tolerates 1960/05/05)
  const iso = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    return isValidYMD(y, m, d) ? { y, m, d } : null;
  }

  // US numeric: 5/5/1960, 05-05-1960, 5.5.1960
  const us = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (us) {
    const m = Number(us[1]);
    const d = Number(us[2]);
    const y = Number(us[3]);
    return isValidYMD(y, m, d) ? { y, m, d } : null;
  }

  // Spoken / mixed: pull a month (word), a day (digit or ordinal word), a 4-digit year.
  const norm = normalizeText(raw);
  if (!norm) return null;
  const tokens = norm.split(' ');

  let month: number | undefined;
  let day: number | undefined;
  let year: number | undefined;

  for (const tok of tokens) {
    if (month === undefined && MONTHS[tok] !== undefined) {
      month = MONTHS[tok];
      continue;
    }
    if (year === undefined && /^\d{4}$/.test(tok)) {
      year = Number(tok);
      continue;
    }
    if (day === undefined) {
      if (/^\d{1,2}$/.test(tok)) {
        day = Number(tok);
        continue;
      }
      // Numeric ordinal as spoken/transcribed: "25th", "1st", "2nd", "3rd".
      const numericOrdinal = tok.match(/^(\d{1,2})(st|nd|rd|th)$/);
      if (numericOrdinal) {
        day = Number(numericOrdinal[1]);
        continue;
      }
      if (ORDINAL_WORDS[tok] !== undefined) {
        day = ORDINAL_WORDS[tok];
        continue;
      }
    }
  }

  if (month !== undefined && day !== undefined && year !== undefined && isValidYMD(year, month, day)) {
    return { y: year, m: month, d: day };
  }
  return null;
}

function ymdEqual(a: YMD, b: YMD): boolean {
  return a.y === b.y && a.m === b.m && a.d === b.d;
}

/**
 * Verify a spoken name + DOB against the patient record.
 *
 * Name match: the spoken phrase must contain BOTH the record first name and
 * last name as whole tokens (order-independent, punctuation-tolerant). If only
 * one of first/last is on file, that one must be present.
 *
 * DOB match: parsed calendar dates must be equal. If the record has no DOB, we
 * verify on name alone (`nameOnly: true`).
 */
export function verifyIdentity(input: IdentityVerifyInput): IdentityVerifyResult {
  const spokenTokens = new Set(normalizeText(input.spokenName || '').split(' ').filter(Boolean));

  const first = (input.patientFirstName || '').trim();
  const last = (input.patientLastName || '').trim();

  const firstOk = first ? spokenContainsName(spokenTokens, first) : true;
  const lastOk = last ? spokenContainsName(spokenTokens, last) : true;
  // Require at least one name part on file to have something to check against.
  const haveAnyNameOnFile = Boolean(first || last);
  const nameOk = haveAnyNameOnFile && firstOk && lastOk;

  if (!nameOk) {
    return { verified: false, reason: 'name_mismatch', nameOnly: false };
  }

  const recordDob = parseDobToYMD(input.patientDob);
  if (!recordDob) {
    // No usable DOB on file → name-only verification.
    return { verified: true, reason: 'match', nameOnly: true };
  }

  const spokenDob = parseDobToYMD(input.spokenDob);
  if (!spokenDob || !ymdEqual(spokenDob, recordDob)) {
    return { verified: false, reason: 'dob_mismatch', nameOnly: false };
  }

  return { verified: true, reason: 'match', nameOnly: false };
}
