/**
 * Transcript filters for the live engine.
 *
 * Deliberately a COPY of the low-information filter that lives as a private
 * helper in `apps/api/src/ws/realtime.ts` (the `lowInformationTranscriptTokens`
 * set and `isLowInformationTranscript`), not an import. Two reasons:
 *
 *  1. House rule 3 freezes `realtime.ts`. Exporting from it to satisfy the live
 *     engine would be a refactor of the rollback path, which is exactly what
 *     that rule forbids until the Realtime engine is deleted.
 *  2. The two engines can then diverge safely — the live engine sees fragments
 *     rather than whole utterances, so what counts as "no information" may not
 *     stay identical.
 *
 * The phantom-transcript guard is NOT copied: it already lives in its own
 * module (`apps/api/src/asr/phantom-transcript.ts`) with its own tests, and is
 * imported directly.
 */

/**
 * Single tokens that carry no clinical information on their own. Matches the
 * Realtime engine's set verbatim as of 2026-09-11; if that list changes there,
 * decide deliberately whether the live engine should follow.
 */
const lowInformationTranscriptTokens = new Set([
  'ah',
  'ahem',
  'cough',
  'eh',
  'hah',
  'hello',
  'hem',
  'hey',
  'hi',
  'hm',
  'hmm',
  'huh',
  'ja',
  'mhm',
  'mm',
  'mmm',
  'mmmm',
  'oh',
  'ok',
  'okay',
  'ugh',
  'uh',
  'uhh',
  'um',
  'umm',
  'yo',
]);

/**
 * True when a transcript is short enough AND composed only of filler tokens.
 *
 * The length guard matters: "okay" is filler, but "okay, I took them all" is a
 * medication answer. Anything over 12 normalized characters is kept regardless.
 */
export function isLowInformationTranscript(transcript: string): boolean {
  const normalized = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return true;
  }

  if (normalized.length > 12) {
    return false;
  }

  return normalized.split(' ').every((token) => lowInformationTranscriptTokens.has(token));
}

/** Exposed for tests and for the ledger's own diagnostics. */
export function isLowInformationToken(token: string): boolean {
  return lowInformationTranscriptTokens.has(token.toLowerCase());
}
