/**
 * Patient summary reading level (English). Flesch-Kincaid grade over the
 * sentences the model wrote, with the words that inflate syllable counts
 * without making a text harder for this patient taken out first: names
 * (capitalized words that do not start a sentence), the patient's own medicine
 * names, numbers. Headings, dates, contacts and fixed lines are never passed
 * in. Pure; no dictionary, a vowel-group syllable count.
 *
 * Grade = 0.39 * (words / sentences) + 11.8 * (syllables / words) - 15.59
 */
import { containsPhrase, escapeRegExp, sentences } from './text';

/** Vowel groups, a silent final "e", "-le" endings; at least 1. */
export function syllables(word: string): number {
  let w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const groups = w.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

export interface ReadabilityResult {
  grade: number | null;
  /** Sentences longer than the limit (index into the sentence list). */
  longSentences: number;
  sentenceCount: number;
  wordCount: number;
}

function stripExcluded(sentence: string, excludedPhrases: readonly string[]): string {
  let out = sentence;
  for (const phrase of [...excludedPhrases].sort((a, b) => b.length - a.length)) {
    if (phrase.trim().length < 2 || !containsPhrase(out, phrase)) continue;
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(phrase)}(?![A-Za-z0-9])`, 'gi'), ' ');
  }
  return out;
}

/**
 * @param texts the model-written item texts (each may hold more than one sentence)
 * @param excludedPhrases medicine names and other proper names to leave out
 */
export function readingLevel(
  texts: readonly string[],
  excludedPhrases: readonly string[] = [],
  sentenceMaxWords = 15
): ReadabilityResult {
  let sentenceCount = 0;
  let wordCount = 0;
  let syllableCount = 0;
  let longSentences = 0;
  for (const text of texts) {
    for (const raw of sentences(text)) {
      const allWords = raw.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) ?? [];
      if (allWords.length > sentenceMaxWords) longSentences += 1;
      const cleaned = stripExcluded(raw, excludedPhrases);
      const tokens = cleaned.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) ?? [];
      const counted = tokens.filter((t, i) => {
        // A capitalized word that does not start the sentence is a name.
        if (i > 0 && /^[A-Z]/.test(t) && t !== 'I') return false;
        return true;
      });
      if (counted.length === 0) continue;
      sentenceCount += 1;
      wordCount += counted.length;
      for (const t of counted) syllableCount += syllables(t);
    }
  }
  if (sentenceCount === 0 || wordCount === 0) {
    return { grade: null, longSentences, sentenceCount, wordCount };
  }
  const grade = 0.39 * (wordCount / sentenceCount) + 11.8 * (syllableCount / wordCount) - 15.59;
  return { grade: Math.round(grade * 10) / 10, longSentences, sentenceCount, wordCount };
}
