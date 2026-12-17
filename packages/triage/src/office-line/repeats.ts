/**
 * Recorded messages repeat word for word; people don't. Pure helpers to spot a
 * line Heather has already heard on this call (the fifth "your call is
 * important to us", a menu starting over).
 */

export function normalizeLine(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9áéíóúñü ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(text: string): Set<string> {
  return new Set(normalizeLine(text).split(' ').filter((t) => t.length > 1));
}

/** Token-set overlap (Jaccard), 0..1. */
export function lineSimilarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / (ta.size + tb.size - shared);
}

export const REPEAT_SIMILARITY = 0.75;
/** Lines this short ("hello", "yes") are too common to call repeats. */
export const REPEAT_MIN_TOKENS = 4;

/** Index of an earlier line this one repeats, or -1. */
export function findRepeat(line: string, earlier: readonly string[]): number {
  if (tokens(line).size < REPEAT_MIN_TOKENS) return -1;
  for (let i = earlier.length - 1; i >= 0; i -= 1) {
    if (lineSimilarity(line, earlier[i]) >= REPEAT_SIMILARITY) return i;
  }
  return -1;
}
