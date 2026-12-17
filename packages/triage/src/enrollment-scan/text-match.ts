/**
 * The one whole-word matcher for every word list in the enrollment scan rules
 * (PLAN sections 3.3, 3.7 to 3.9). Pure.
 *
 * foldText: lowercase, strip accents (NFKD, then drop U+0300 to U+036F), and
 * turn every run of characters that are not letters or digits into one space,
 * trimmed. Folded text is therefore single-space separated words.
 *
 * hasPhrase: true when the folded phrase appears in the folded text with a word
 * boundary on both sides, so 'uti' never matches "routine", 'sal' never matches
 * "salud" and 'dr' never matches "address". Dates, numbers and phone numbers
 * are read from the original text, never from folded text.
 */

const COMBINING_MARKS = /[̀-ͯ]/g;
const NON_WORD_RUNS = /[^\p{L}\p{N}]+/gu;

export function foldText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(NON_WORD_RUNS, ' ')
    .trim();
}

/**
 * `folded` must already be the output of foldText (fold once, match many).
 * The phrase is folded here. An empty phrase never matches.
 */
export function hasPhrase(folded: string, phrase: string): boolean {
  const p = foldText(phrase);
  if (!p || !folded) return false;
  return ` ${folded} `.includes(` ${p} `);
}
