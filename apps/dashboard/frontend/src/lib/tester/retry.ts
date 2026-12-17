/**
 * /try "Try a different reply" (Dec 14, 2026, FEATURE_TESTER_REPLY_RETRY):
 * the page's types and pure helpers. After a call has ended the tester picks
 * one of Heather's lines and gets a new version (chips, a direction, or their
 * own words). Nothing is sent to anyone; each try is saved as feedback.
 */

export type TesterRetryLineKind = 'symptom' | 'filler' | 'teaching' | 'question' | 'closing';
export type TesterRetryVerdict = 'better' | 'same' | 'worse';

export interface TesterRetryChip {
  id: string;
  label: string;
  kinds: TesterRetryLineKind[] | 'all';
}

export interface TesterRetry {
  id: string;
  turnIdx: number;
  lineKind: TesterRetryLineKind;
  mode: 'direction' | 'own';
  chips: string[];
  direction: string | null;
  originalText: string;
  newText: string;
  safetyFlags: string[];
  safetyNotes: string[];
  verdict: TesterRetryVerdict | null;
  verdictReason: string | null;
  createdAt: string;
}

export interface TesterRetriesView {
  callId: string;
  lineKinds: Record<string, TesterRetryLineKind>;
  lineKindLabels: Record<TesterRetryLineKind, string>;
  chips: TesterRetryChip[];
  canGenerate: boolean;
  linesWithPrompt: number[];
  retries: TesterRetry[];
  remaining: number;
  max: number;
}

export type TesterRetryRequest =
  | { turnIdx: number; mode: 'direction'; chips: string[]; direction?: string }
  | { turnIdx: number; mode: 'own'; ownText: string };

export const RETRY_MAX_CHIPS = 3;
export const RETRY_DIRECTION_MAX = 300;
export const RETRY_OWN_MAX = 800;

export const VERDICT_LABELS: Record<TesterRetryVerdict, string> = {
  better: 'Better',
  same: 'About the same',
  worse: 'Worse',
};

/** The chips offered on a line of this kind, general ones first. */
export function chipsFor(view: Pick<TesterRetriesView, 'chips'>, kind: TesterRetryLineKind): TesterRetryChip[] {
  return view.chips.filter((chip) => chip.kinds === 'all' || chip.kinds.includes(kind));
}

/** Picking a chip toggles it; a fourth pick is ignored. */
export function toggleChip(picked: readonly string[], id: string): string[] {
  if (picked.includes(id)) return picked.filter((chip) => chip !== id);
  if (picked.length >= RETRY_MAX_CHIPS) return [...picked];
  return [...picked, id];
}

/** Can "Try it" be pressed. */
export function canSubmitRetry(input: { mode: 'direction' | 'own'; chips: readonly string[]; direction: string; ownText: string; remaining: number }): boolean {
  if (input.remaining <= 0) return false;
  if (input.mode === 'own') return input.ownText.trim().length > 0;
  return input.chips.length > 0 || input.direction.trim().length > 0;
}

/** Tries made so far on each line. */
export function retriesByLine(retries: readonly TesterRetry[]): Record<number, TesterRetry[]> {
  const out: Record<number, TesterRetry[]> = {};
  for (const retry of retries) (out[retry.turnIdx] ??= []).push(retry);
  return out;
}

const ERROR_TEXT: Record<string, string> = {
  call_not_finished: 'You can try other replies once the call has ended.',
  not_heather_line: 'Pick one of Heather’s lines.',
  limit_reached: 'You have used all the tries for this call.',
  not_recorded: 'Heather’s instructions were not recorded for this line, so only “Write it myself” works here.',
  no_model: 'New versions are not available right now. You can still write it yourself.',
  model_failed: 'Heather could not come up with a new version just now. Please try again.',
  empty_reply: 'Heather could not come up with a new version just now. Please try again.',
  nothing_asked: 'Pick a chip or write what to change.',
  no_text: 'Write the reply first.',
  bad_chip: 'Something went wrong. Please try again.',
  too_many_chips: `Pick up to ${RETRY_MAX_CHIPS} chips.`,
  reason_required: 'This version leaves something out. Say in a few words why it is still better.',
};

export function retryErrorText(code: string | undefined, status: number): string {
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
  if (status === 429) return 'Too many tries at once. Please wait a minute and try again.';
  return 'Something went wrong. Please try again.';
}

// ---------------------------------------------------------------------------
// Coached re-calls: Heather calls again with the "Better" corrections.
// ---------------------------------------------------------------------------

export interface TesterCoachedCall {
  id: string;
  attempt: number;
  status: 'in_progress' | 'ready' | 'failed';
  problem: string | null;
  startedAt: string;
  corrections: number;
}

export interface TesterCoachingView {
  rootCallId: string;
  step: 'teach_back' | 'follow_up';
  corrections: Array<{ retryId: string; lineKind: TesterRetryLineKind; originalText: string; newText: string }>;
  calls: TesterCoachedCall[];
  used: number;
  max: number;
  canStart: boolean;
  refusal: string | null;
  refusalText: string | null;
}

/** The coached call ringing or live right now, if any. */
export function coachedCallInFlight(view: Pick<TesterCoachingView, 'calls'> | null): TesterCoachedCall | null {
  return view?.calls.find((call) => call.status === 'in_progress') ?? null;
}

export function coachedCallStatusText(call: Pick<TesterCoachedCall, 'status' | 'problem'>): string {
  if (call.status === 'in_progress') return 'Calling or live';
  if (call.status === 'ready') return 'Finished';
  return call.problem ?? 'Did not go through';
}
