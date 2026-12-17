/**
 * Pure folds for the two live ED panes (ADD-G G2/G4).
 *
 * They live outside the components on purpose: these are the two places where
 * a live pane can lie to the reader — by showing a re-published finding twice,
 * or by inventing a teach-back row it has not actually seen — so they are
 * separately testable, and a component file stays a component file (the
 * project's react-refresh rule).
 */

import type { TeachBackResultRow } from '../../api';

export type ReasoningKind = 'noticed' | 'tier' | 'next';

export interface ReasoningLine {
  id: string;
  kind: ReasoningKind;
  text: string;
  at: string;
}

/**
 * How many lines one list keeps. A call does not produce more than a handful;
 * the cap only stops an unexpected loop from growing the page without bound.
 */
export const MAX_LINES_PER_LIST = 40;

export function isReasoningKind(value: unknown): value is ReasoningKind {
  return value === 'noticed' || value === 'tier' || value === 'next';
}

/**
 * Fold one incoming event into the list, newest last, deduped on
 * (kind, text): the same finding re-published by a retry must not appear twice
 * beside itself. The same text in a DIFFERENT list is kept — "antibiotic not
 * picked up" as a finding and as a next action are two facts, not one.
 */
export function appendReasoningLine(
  lines: ReasoningLine[],
  line: ReasoningLine
): ReasoningLine[] {
  const duplicate = lines.some(
    (existing) => existing.kind === line.kind && existing.text === line.text
  );
  if (duplicate) return lines;
  const next = [...lines, line];
  const ofKind = next.filter((entry) => entry.kind === line.kind);
  if (ofKind.length <= MAX_LINES_PER_LIST) return next;
  const drop = new Set(ofKind.slice(0, ofKind.length - MAX_LINES_PER_LIST).map((e) => e.id));
  return next.filter((entry) => !drop.has(entry.id));
}

export interface LiveTeachBackEvent {
  transcriptId?: string | null;
  itemKey?: string;
  outcome?: string;
  attempts?: number;
  reTaught?: boolean;
}

/**
 * G2 — fold one live `teach_back:result` into the rows already on screen.
 *
 * The repository upserts on (transcriptId, itemKey), so a second result for
 * the same item on the same call REPLACES the first (that is the whole point:
 * the model logs before and after a re-teach, and where the patient finally
 * landed is the answer). This mirrors that rule in the card, in place, so an
 * item flips from Incorrect to Correct during the call without a refetch flash.
 *
 * Returns null when the event names an item this card has never seen — a new
 * item needs its real row (id, patient words, missing concepts), which only
 * the server has, so the caller refetches instead of inventing one.
 */
export function applyLiveTeachBackResult(
  rows: TeachBackResultRow[],
  event: LiveTeachBackEvent
): TeachBackResultRow[] | null {
  const itemKey = typeof event.itemKey === 'string' ? event.itemKey.trim() : '';
  const outcome = event.outcome;
  if (!itemKey) return null;
  if (outcome !== 'correct' && outcome !== 'partial' && outcome !== 'incorrect') return null;

  const index = rows.findIndex(
    (row) => row.itemKey === itemKey && (row.transcriptId ?? null) === (event.transcriptId ?? null)
  );
  if (index === -1) return null;

  const current = rows[index];
  const updated: TeachBackResultRow = {
    ...current,
    outcome,
    attempts:
      typeof event.attempts === 'number' && Number.isFinite(event.attempts)
        ? Math.max(1, Math.round(event.attempts))
        : current.attempts,
    // Never un-set a re-teach that already happened.
    reTaught: event.reTaught === true ? true : current.reTaught,
  };
  // Nothing actually moved: return the SAME array so React skips the re-render.
  if (
    updated.outcome === current.outcome &&
    updated.attempts === current.attempts &&
    updated.reTaught === current.reTaught
  ) {
    return rows;
  }
  const next = [...rows];
  next[index] = updated;
  return next;
}
