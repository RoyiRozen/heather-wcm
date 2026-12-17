/**
 * Developer-mode trigger detection for the voice stack.
 *
 * A developer enters a hidden debugging mode mid-call by speaking a code phrase,
 * and leaves it with a second phrase. The phrases are deliberately unnatural, so
 * a contiguous occurrence ANYWHERE in the turn is treated as a deliberate
 * trigger — this survives ASR adding leading/trailing filler, which a strict
 * whole-utterance match did not. It is additionally gated behind
 * FEATURE_VOICE_DEV_MODE at the call site, so with the flag off this detector's
 * result is never acted on and a patient can never reach it.
 */

export type DevModeTrigger = 'enter' | 'exit' | null;

/** Lowercase, drop punctuation, collapse whitespace so ASR variance folds out. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const ENTER = 'override default cadence debug';
const EXIT = 'override default cadence normal';

/**
 * Returns 'enter' / 'exit' when the utterance contains the code phrase, else
 * null. Exit is checked first so it wins if both somehow appear in one turn.
 */
export function detectDevModeTrigger(text: string | null | undefined): DevModeTrigger {
  if (!text || !text.trim()) return null;
  const n = normalize(text);
  if (n.includes(EXIT) || n.includes('exit developer mode') || n.includes('exit dev mode')) {
    return 'exit';
  }
  if (n.includes(ENTER)) return 'enter';
  return null;
}
