/**
 * The symptom check chip's pure halves (FEATURE_SYMPTOM_CHECK): the tone of
 * each pill, when to check back, and the short "when" words. No DOM.
 *
 * Brand rules: warm status tones (sage, sand, deepened coral), pills only, no
 * colored left strokes, no em dashes in the words.
 */
import type { PatientSymptomChecks, RecentSymptomCheckOutcome } from '../../api/symptom-checks';

export interface Tone {
  color: string;
  bg: string;
}

export const SAGE: Tone = { color: '#4E8C73', bg: '#E5F0EA' };
export const SAND: Tone = { color: '#B57A43', bg: '#F8EADB' };
export const CORAL: Tone = { color: '#D2553F', bg: '#FBE7E0' };

/** An open check is waiting on someone: sand (Watch). */
export const OPEN_TONE: Tone = SAND;

export function outcomeTone(outcome: RecentSymptomCheckOutcome): Tone {
  if (outcome === 'noted') return SAGE;
  if (outcome === 'emergency') return CORAL;
  return SAND;
}

/** Every 15 s while a check is open (an answer can land any minute), else every 60 s. */
export function nextSymptomCheckPollDelayMs(view: PatientSymptomChecks | null): number {
  return view?.open ? 15_000 : 60_000;
}

/** "just now", "12 min ago", "3 h ago", "2 days ago". */
export function whenLabel(at: string, nowMs: number): string {
  const ms = Math.max(0, nowMs - Date.parse(at));
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? 'day' : 'days'} ago`;
}

/** The chip shows when a check is open or one was decided in the last few days. */
export function hasSomethingToShow(view: PatientSymptomChecks | null): boolean {
  return Boolean(view && (view.open || view.recent.length > 0));
}

/** "By text" / "On a call" / "On the web". */
export function channelWords(channel: string): string {
  return channel === 'text' ? 'By text' : channel === 'web' ? 'On the web' : 'On a call';
}
