/**
 * Live call supervision card: pure state and wording (FEATURE_LIVE_CALL_SUPERVISION).
 *
 * The transcript merge itself is the shared reducer
 * (packages/common/src/call-supervision/transcript.ts, also used by the API
 * hub): keyed by stable item id, revision-guarded, gap-detected by cursor.
 * This module adds the card's state around it: which call to show, folding
 * snapshots and socket events, how often to poll (more often when the socket is
 * not live, since polling mode delivers no live call events), idempotency keys,
 * and the countdown and question wording. Presentation only: the server
 * enforces every permission (the view carries what this viewer may do).
 * No em dashes in any string.
 */
import {
  applyTranscriptPage,
  applyTurnEvent,
  EMPTY_TRANSCRIPT,
  type TranscriptMergeState,
} from '../../../../../../packages/common/src/call-supervision/transcript';
import type { SupervisionTurn } from '../../../../../../packages/common/src/call-supervision/types';
import { CANCEL_REASON_LABELS } from '../../../../../../packages/common/src/call-supervision/labels';
import {
  isTerminalLifecycle,
  type SupervisedCallView,
  type SupervisionQuestionView,
  type SupervisionServerEvent,
  type SupervisionTranscriptPage,
} from '../../../../../../packages/common/src/call-supervision/types';

export interface SupervisionCardState {
  /** Newest first. */
  calls: SupervisedCallView[];
  focusId: string | null;
  transcripts: Readonly<Record<string, TranscriptMergeState>>;
}

export const EMPTY_SUPERVISION_CARD: SupervisionCardState = { calls: [], focusId: null, transcripts: {} };

const DAY_MS = 24 * 60 * 60_000;

/**
 * Still in progress for the card's purposes: not terminal AND not finalized.
 * A call whose end was never confirmed stays 'uncertain' after the sweep
 * finalizes it (its status keeps saying so), but it no longer holds the focus
 * or the fast poll.
 */
export function isCallInProgress(call: Pick<SupervisedCallView, 'lifecycle' | 'observedOutcome'>): boolean {
  return !isTerminalLifecycle(call.lifecycle) && call.observedOutcome === null;
}

/**
 * Heather can still be handed something on this call right now: answered,
 * audio link up, no End Call, not finalized. "Passing it to Heather now" is
 * said only then; an uncertain or ending call has no session to receive it.
 */
export function isCallLinkLive(call: Pick<SupervisedCallView, 'lifecycle' | 'mediaState' | 'endRequest' | 'observedOutcome'>): boolean {
  return call.lifecycle === 'in_progress' && call.mediaState === 'connected' && !call.endRequest && call.observedOutcome === null;
}

/** The saved transcript has lines this card has not loaded yet (the view carries the call's latest cursor). */
export function transcriptBehind(state: SupervisionCardState, call: Pick<SupervisedCallView, 'id' | 'lastCursor' | 'permissions'>): boolean {
  return call.permissions.viewTranscript && call.lastCursor > replayCursor(state, call.id);
}

function sortNewest(calls: SupervisedCallView[]): SupervisedCallView[] {
  return [...calls].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : -1));
}

/** A live call first; then the newest with an open handoff; then the newest from the last day. */
export function pickFocusCall(calls: readonly SupervisedCallView[], nowMs: number): string | null {
  const ordered = sortNewest([...calls]);
  const live = ordered.find((c) => isCallInProgress(c));
  if (live) return live.id;
  const open = ordered.find((c) => c.handoff && c.handoff.state !== 'closed');
  if (open) return open.id;
  const recent = ordered.find((c) => nowMs - Date.parse(c.createdAt) < DAY_MS);
  return recent ? recent.id : null;
}

export function focusCall(state: SupervisionCardState): SupervisedCallView | null {
  return state.calls.find((c) => c.id === state.focusId) ?? null;
}

/**
 * The newer of two views of one call by viewRevision (which grows with every
 * change to the call, its questions or its handoff): an older read that lands
 * late never replaces a newer view. Views without a revision are taken as given.
 */
export function newerView(current: SupervisedCallView | undefined, incoming: SupervisedCallView): SupervisedCallView {
  if (!current || typeof current.viewRevision !== 'number' || typeof incoming.viewRevision !== 'number') return incoming;
  return incoming.viewRevision < current.viewRevision ? current : incoming;
}

/** Replace the call list (a REST load). Keeps transcripts; keeps the focus while it is still worth showing. */
export function applyCallList(state: SupervisionCardState, calls: readonly SupervisedCallView[], nowMs: number): SupervisionCardState {
  const sorted = sortNewest(calls.map((call) => newerView(state.calls.find((c) => c.id === call.id), call)));
  const preferred = pickFocusCall(sorted, nowMs);
  const current = state.focusId ? sorted.find((c) => c.id === state.focusId) : undefined;
  // A new live call takes over; otherwise keep showing the current one.
  const preferredCall = preferred ? sorted.find((c) => c.id === preferred) : undefined;
  const focusId = preferredCall && isCallInProgress(preferredCall) ? preferredCall.id : current ? current.id : preferred;
  return { ...state, calls: sorted, focusId };
}

/** Insert or replace one call view (a socket event or an action response). */
export function upsertCall(state: SupervisionCardState, call: SupervisedCallView): SupervisionCardState {
  const others = state.calls.filter((c) => c.id !== call.id);
  const calls = sortNewest([...others, newerView(state.calls.find((c) => c.id === call.id), call)]);
  return { ...state, calls, focusId: state.focusId ?? call.id };
}

export function transcriptFor(state: SupervisionCardState, callId: string): TranscriptMergeState {
  return state.transcripts[callId] ?? EMPTY_TRANSCRIPT;
}

export function applyTranscriptPageFor(state: SupervisionCardState, callId: string, page: SupervisionTranscriptPage): SupervisionCardState {
  if (page.callId !== callId) return state;
  return { ...state, transcripts: { ...state.transcripts, [callId]: applyTranscriptPage(transcriptFor(state, callId), page) } };
}

/** The socket's snapshot after subscribing: the viewer's call view plus the transcript after our cursor. */
export function applySnapshotMessage(
  state: SupervisionCardState,
  data: { callId?: unknown; call?: SupervisedCallView; page?: SupervisionTranscriptPage } | null | undefined
): SupervisionCardState {
  if (!data || typeof data.callId !== 'string' || !data.call || data.call.id !== data.callId) return state;
  let next = upsertCall(state, data.call);
  if (data.page) next = applyTranscriptPageFor(next, data.callId, data.page);
  return next;
}

/** One socket event. `resync` = the server could not keep up: refetch from the cursor over REST. */
export function applySupervisionEvent(
  state: SupervisionCardState,
  event: SupervisionServerEvent | null | undefined
): { state: SupervisionCardState; resync: boolean } {
  if (!event || typeof event !== 'object' || typeof (event as { callId?: unknown }).callId !== 'string') return { state, resync: false };
  if (event.kind === 'resync') return { state, resync: true };
  if (event.kind === 'call') {
    if (!event.call || event.call.id !== event.callId) return { state, resync: false };
    return { state: upsertCall(state, event.call), resync: false };
  }
  if (event.kind === 'turn' && event.turn) {
    // A turn bound to a different work item than the call on screen is stray: refuse it.
    const shown = state.calls.find((c) => c.id === event.callId);
    if (shown && event.workItem && (event.workItem.id !== shown.workItem.id || event.workItem.type !== shown.workItem.type)) return { state, resync: false };
    const merged = applyTurnEvent(transcriptFor(state, event.callId), event);
    if (merged === transcriptFor(state, event.callId)) return { state, resync: false };
    return { state: { ...state, transcripts: { ...state.transcripts, [event.callId]: merged } }, resync: false };
  }
  return { state, resync: false };
}

export function needsReplay(state: SupervisionCardState, callId: string): boolean {
  return transcriptFor(state, callId).needsReplay;
}

export function replayCursor(state: SupervisionCardState, callId: string): number {
  return transcriptFor(state, callId).maxCursor;
}

/**
 * The card's own REST poll (the socket's polling fallback never replays call
 * events). Null = stop. While the socket is live the poll is only a safety
 * net; without it the transcript and status come from this poll alone.
 */
export function nextSupervisionPollDelayMs(focus: SupervisedCallView | null, socketLive: boolean): number {
  if (focus && isCallInProgress(focus)) return socketLive ? 15_000 : 4_000;
  // No call in progress: while the socket is live the patient watch announces
  // a new call at once; without it this poll is the only way to find one, so
  // it never waits longer than 10 s.
  const settled = !focus ? 30_000 : !focus.handoff ? 5_000 : focus.handoff.state !== 'closed' ? 30_000 : 60_000;
  return socketLive ? settled : Math.min(settled, 10_000);
}

/** An idempotency key the server accepts (8 to 64 of [A-Za-z0-9_-]). */
export function newRequestKey(prefix: 'end' | 'answer', random: () => string = defaultRandom): string {
  const raw = `${prefix}-${random()}`.replace(/[^A-Za-z0-9_-]/g, '');
  return raw.length >= 8 ? raw.slice(0, 64) : `${raw}${'0'.repeat(8 - raw.length)}`;
}

function defaultRandom(): string {
  const cryptoRef = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoRef?.randomUUID) return cryptoRef.randomUUID();
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** "1 min 05 s left", "45 s left", or "Time is up" (always from the server's deadline). */
export function deadlineLabel(deadlineIso: string, nowMs: number): string {
  const at = Date.parse(deadlineIso);
  if (!Number.isFinite(at)) return '';
  const seconds = Math.ceil((at - nowMs) / 1000);
  if (seconds <= 0) return 'Time is up';
  if (seconds < 60) return `${seconds} s left`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${String(seconds % 60).padStart(2, '0')} s left`;
}

/**
 * 1-based line numbers for the transcript as shown, keyed by position.
 * Positions can have gaps (a line that turned out empty is never shown), so
 * the number is the line's place in the shown list, not its position.
 */
export function transcriptLineNumbers(turns: readonly Pick<SupervisionTurn, 'position'>[]): Map<number, number> {
  const lines = new Map<number, number>();
  [...turns]
    .map((t) => t.position)
    .sort((a, b) => a - b)
    .forEach((position) => {
      if (!lines.has(position)) lines.set(position, lines.size + 1);
    });
  return lines;
}

/** The shown line at a position (exact), or at the last shown position before it; null when none. */
export function lineForPosition(lines: ReadonlyMap<number, number>, position: number | null | undefined, mode: 'exact' | 'at_or_before'): number | null {
  if (typeof position !== 'number' || !Number.isFinite(position)) return null;
  const exact = lines.get(position);
  if (exact !== undefined || mode === 'exact') return exact ?? null;
  let best: number | null = null;
  let bestPosition = Number.NEGATIVE_INFINITY;
  for (const [p, line] of lines) {
    if (p <= position && p > bestPosition) {
      bestPosition = p;
      best = line;
    }
  }
  return best;
}

export interface QuestionStatusContext {
  /** Heather can still be handed something on this call (isCallLinkLive): words may still be on their way. */
  linkLive: boolean;
  /** Maps a transcript position to the line number shown, when the transcript is on screen. */
  lineFor?: (position: number) => number | null;
}

/**
 * What happened to a question, in plain words, claiming no more than the
 * records show: "given to Heather" is a delivery record, "said it on the
 * call" needs her line in the saved transcript, and a follow-up item is
 * named only once it exists.
 */
export function questionStatusText(q: SupervisionQuestionView, ctx: QuestionStatusContext = { linkLive: false }): string {
  const sentToOwner = q.routedPendingItemId
    ? ' It was sent to the owner as a follow-up item.'
    : ' It is being sent to the owner as a follow-up item.';
  switch (q.state) {
    case 'pending':
      return 'Waiting for an answer';
    case 'answered': {
      const who = q.answeredByName ? `${q.answeredByName}` : 'A care manager';
      const head = `${who} answered: ${q.answer?.label ?? 'an option'}.`;
      if (!q.deliveredAt) {
        return `${head} ${ctx.linkLive ? 'Passing it to Heather now.' : 'Heather was not given the answer on the call.'}`;
      }
      if (q.relayPosition !== null && q.relayPosition !== undefined) {
        const line = ctx.lineFor ? ctx.lineFor(q.relayPosition) : null;
        return `${head} Heather said it on the call${line ? ` (transcript line ${line})` : ''}.`;
      }
      return `${head} Heather was given the answer. ${ctx.linkLive ? 'Waiting for her to say it.' : 'The transcript does not show her saying it on the call.'}`;
    }
    case 'expired': {
      const fallback =
        q.deliveredAt && q.deliveryKind === 'fallback'
          ? ' Heather was given the fallback line.'
          : ctx.linkLive
            ? ' Passing the fallback line to Heather now.'
            : ' Heather was not given the fallback line on the call.';
      return `No answer in time.${fallback}${sentToOwner}`;
    }
    case 'cancelled':
      return `Not answered: ${q.cancelReason ? CANCEL_REASON_LABELS[q.cancelReason] : 'it was cancelled'}.${sentToOwner}`;
    default:
      return '';
  }
}

/** "Heather reported this after transcript line 5" for the reported-outcome evidence, or null. */
export function reportedOutcomeLineText(evidence: readonly { kind: string; toPosition: number | null }[], lineFor: (position: number) => number | null): string | null {
  const ref = evidence.find((e) => e.kind === 'reported_outcome');
  if (!ref || ref.toPosition === null) return null;
  const line = lineFor(ref.toPosition);
  return line ? `Heather reported this after transcript line ${line}.` : null;
}

/** The pending question of a call, if any (at most one). */
export function pendingQuestion(call: SupervisedCallView | null): SupervisionQuestionView | null {
  return call?.questions.find((q) => q.state === 'pending') ?? null;
}

/** "the patient's records" style safety copy shown with every supervised call. */
export const TASK_RESOLUTION_NOTE = 'A finished call does not close the task. A person closes it after reviewing what happened.';
export const END_CALL_CONFIRM_TEXT = 'End this call now? Anything already confirmed on the call stays as recorded.';
