import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RedFlag } from './ed-diagnosis-modules';

export interface UniversalRedFlagRow {
  key: string;
  en: string;
  es: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

export interface UniversalRedFlagFile {
  version: number;
  note?: string;
  rows: UniversalRedFlagRow[];
}

class UniversalRedFlagSchemaError extends Error {
  constructor(rowIndex: number, field: string, detail: string) {
    super(`ed_universal_emergent_red_flags row ${rowIndex} (${field}): ${detail}`);
    this.name = 'UniversalRedFlagSchemaError';
  }
}

function requireString(value: unknown, rowIndex: number, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UniversalRedFlagSchemaError(rowIndex, field, 'must be a non-empty string');
  }
  return value.trim();
}

function requireNullableString(
  value: unknown,
  rowIndex: number,
  field: string
): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new UniversalRedFlagSchemaError(rowIndex, field, 'must be a string or null');
  }
  return value.trim() || null;
}

/** Validate the entire file and fail on the first malformed, row-indexed field. */
export function parseUniversalRedFlagFile(raw: unknown): UniversalRedFlagFile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('ed_universal_emergent_red_flags: file must be a JSON object');
  }

  const file = raw as Record<string, unknown>;
  if (typeof file.version !== 'number' || !Number.isFinite(file.version)) {
    throw new Error('ed_universal_emergent_red_flags: "version" must be a number');
  }
  if (file.note !== undefined && typeof file.note !== 'string') {
    throw new Error('ed_universal_emergent_red_flags: "note" must be a string when provided');
  }
  if (!Array.isArray(file.rows)) {
    throw new Error('ed_universal_emergent_red_flags: "rows" must be an array');
  }

  const rows = file.rows.map((rawRow, index): UniversalRedFlagRow => {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
      throw new UniversalRedFlagSchemaError(index, 'row', 'must be an object');
    }
    const row = rawRow as Record<string, unknown>;
    return {
      key: requireString(row.key, index, 'key'),
      en: requireString(row.en, index, 'en'),
      es: requireString(row.es, index, 'es'),
      reviewedBy: requireNullableString(row.reviewedBy, index, 'reviewedBy'),
      reviewedAt: requireNullableString(row.reviewedAt, index, 'reviewedAt'),
    };
  });

  return {
    version: file.version,
    ...(typeof file.note === 'string' ? { note: file.note } : {}),
    rows,
  };
}

/** THE REVIEW GATE: only rows signed by a named reviewer can reach a prompt. */
export function reviewedUniversalRedFlags(
  file: UniversalRedFlagFile
): UniversalRedFlagRow[] {
  return file.rows.filter((row) => Boolean(row.reviewedBy?.trim()));
}

const UNIVERSAL_RED_FLAGS_PATH = resolve(
  __dirname,
  '../../../../clinical/ed_universal_emergent_red_flags.json'
);

let cachedReviewedRedFlags: RedFlag[] | undefined;

/**
 * Load once at call setup (the same posture as DailyMed), validate every row,
 * apply the review gate, and expose only the prompt-safe RedFlag shape.
 */
export function loadReviewedUniversalRedFlags(): RedFlag[] {
  if (cachedReviewedRedFlags) return cachedReviewedRedFlags;

  const parsed = parseUniversalRedFlagFile(
    JSON.parse(readFileSync(UNIVERSAL_RED_FLAGS_PATH, 'utf8')) as unknown
  );
  cachedReviewedRedFlags = reviewedUniversalRedFlags(parsed).map(({ key, en, es }) => ({
    key,
    en,
    es,
  }));
  return cachedReviewedRedFlags;
}
