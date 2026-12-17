/**
 * Live call supervision: the ONE merge rule for transcript turns, shared by the
 * API hub and the clinician dashboard. Pure and browser-safe.
 *
 * Rules (each pinned by tests):
 *   - A turn is keyed by its stable `turnKey` (the realtime item id + content
 *     index). Text is always the full text so far, so a duplicate or replayed
 *     event can only replace text, never repeat it.
 *   - A higher `revision` wins. A partial never replaces a final. At equal
 *     revision a final beats a partial, and a persisted copy beats an unsaved one.
 *   - Persisted changes carry the call's change `cursor` and the `prevCursor`
 *     they follow. A change whose prevCursor is not our cursor is a gap: the
 *     turn is still shown, but the cursor does not move and `needsReplay` is
 *     set so the client fetches the missing range.
 *   - Display order is conversation order (`position`), not arrival order.
 *   - State is bounded: past MAX_TURNS the earliest turns are dropped.
 */
import type { SupervisionTranscriptPage, SupervisionTurn, SupervisionTurnEvent } from './types';

export const MAX_TURNS = 600;
export const MAX_TURN_TEXT = 4000;

export interface TranscriptMergeState {
  turns: Readonly<Record<string, SupervisionTurn>>;
  /** Highest change cursor we hold with no gap before it. */
  maxCursor: number;
  /** A gap was seen: fetch persisted changes after `maxCursor`. */
  needsReplay: boolean;
}

export const EMPTY_TRANSCRIPT: TranscriptMergeState = { turns: {}, maxCursor: 0, needsReplay: false };

/** Clamp text to the bound every surface agrees on. */
export function boundTurnText(text: string): string {
  if (text.length <= MAX_TURN_TEXT) return text;
  return `${text.slice(0, MAX_TURN_TEXT - 3)}...`;
}

/** True when `incoming` should replace `existing` (see the rules above). */
export function supersedes(existing: SupervisionTurn | undefined, incoming: SupervisionTurn): boolean {
  if (!existing) return true;
  if (existing.final && !incoming.final) return false;
  if (incoming.revision > existing.revision) return true;
  if (incoming.revision < existing.revision) return false;
  // Equal revision: prefer final over partial, then a persisted copy over an unsaved one.
  if (incoming.final && !existing.final) return true;
  if (incoming.persisted && !existing.persisted) return true;
  if (incoming.cursor !== null && existing.cursor === null) return true;
  return false;
}

function bounded(turns: Record<string, SupervisionTurn>): Record<string, SupervisionTurn> {
  const keys = Object.keys(turns);
  if (keys.length <= MAX_TURNS) return turns;
  const ordered = orderTurns(Object.values(turns));
  const keep = ordered.slice(ordered.length - MAX_TURNS);
  const next: Record<string, SupervisionTurn> = {};
  for (const turn of keep) next[turn.turnKey] = turn;
  return next;
}

function mergeOne(turns: Record<string, SupervisionTurn>, turn: SupervisionTurn): boolean {
  const existing = turns[turn.turnKey];
  if (!supersedes(existing, turn)) return false;
  // Position is fixed by the first sighting; a later copy never moves the turn.
  const position = existing ? existing.position : turn.position;
  turns[turn.turnKey] = { ...turn, text: boundTurnText(turn.text), position };
  return true;
}

/** Apply one live turn event (partial or persisted change). */
export function applyTurnEvent(state: TranscriptMergeState, event: Pick<SupervisionTurnEvent, 'turn' | 'prevCursor'>): TranscriptMergeState {
  const turns = { ...state.turns };
  const changed = mergeOne(turns, event.turn);
  let { maxCursor, needsReplay } = state;
  const cursor = event.turn.cursor;
  if (cursor !== null) {
    if (cursor <= maxCursor) {
      // An old or duplicate change: merged by revision above, cursor untouched.
    } else if (event.prevCursor === maxCursor) {
      maxCursor = cursor;
    } else {
      needsReplay = true;
    }
  }
  if (!changed && maxCursor === state.maxCursor && needsReplay === state.needsReplay) return state;
  return { turns: bounded(turns), maxCursor, needsReplay };
}

/** Apply a snapshot or replay page (from subscribe or the REST transcript route). */
export function applyTranscriptPage(state: TranscriptMergeState, page: Pick<SupervisionTranscriptPage, 'afterCursor' | 'lastCursor' | 'turns' | 'hasMore' | 'partials'>): TranscriptMergeState {
  const turns = { ...state.turns };
  for (const turn of page.turns) mergeOne(turns, turn);
  for (const turn of page.partials) mergeOne(turns, turn);
  let { maxCursor, needsReplay } = state;
  if (page.afterCursor <= maxCursor) {
    // Only cursors actually delivered count; a lastCursor beyond them (a turn
    // saved while the page was read) means fetch again, never "already held".
    const highest = page.turns.reduce((max, turn) => (turn.cursor !== null && turn.cursor > max ? turn.cursor : max), page.afterCursor);
    if (highest > maxCursor) maxCursor = highest;
    // A held change above our cursor (from an earlier gap) means something is still missing.
    const heldAbove = Object.values(turns).some((turn) => turn.cursor !== null && turn.cursor > maxCursor);
    needsReplay = page.hasMore || page.lastCursor > maxCursor || heldAbove;
  } else {
    // This page does not connect to what we hold: keep asking from our cursor.
    needsReplay = true;
  }
  return { turns: bounded(turns), maxCursor, needsReplay };
}

/** Conversation order: first-heard position, then persistence order, then key. */
export function orderTurns(turns: readonly SupervisionTurn[]): SupervisionTurn[] {
  return [...turns].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    const ac = a.cursor ?? Number.MAX_SAFE_INTEGER;
    const bc = b.cursor ?? Number.MAX_SAFE_INTEGER;
    if (ac !== bc) return ac - bc;
    return a.turnKey < b.turnKey ? -1 : a.turnKey > b.turnKey ? 1 : 0;
  });
}

/** The turns to render, in conversation order, empty text dropped. */
export function displayTurns(state: TranscriptMergeState): SupervisionTurn[] {
  return orderTurns(Object.values(state.turns)).filter((turn) => turn.text.trim().length > 0);
}
