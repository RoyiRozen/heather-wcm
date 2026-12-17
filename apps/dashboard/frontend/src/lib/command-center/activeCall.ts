import type { CallHistoryEntry } from '../../api';

/**
 * Provider statuses that mean the call has not reached an outcome yet.
 * Mirrors the non-terminal half of the call_status enum
 * (queued|ringing|in-progress|completed|failed|busy|no-answer).
 */
const OPEN_CALL_STATUSES = new Set(['queued', 'ringing', 'in-progress']);

/**
 * The call a patient currently has open, or null.
 *
 * A row only counts as open when it has no completedAt AND a non-terminal
 * status: a stranded session can keep a stale in-progress status long after
 * the call is over, and completedAt is the more reliable signal of the two.
 * A sessionId is required because it is what the end-call endpoint acts on —
 * a row without one cannot be stopped, so offering the button would be a lie.
 */
/**
 * An "open" call older than this cannot still be live — no real call runs an
 * hour (inactivity watchdogs end them long before). A deploy force-close that
 * beat the Twilio "completed" callback leaves the row open forever; without
 * this bound the dashboard showed "Call in progress" (with a live End-call
 * button) hours after the call died. The server also heals such rows at boot.
 */
const MAX_ACTIVE_CALL_AGE_MS = 60 * 60 * 1000;

export function findActiveCall(
  calls: CallHistoryEntry[] | undefined,
  now: Date = new Date()
): CallHistoryEntry | null {
  if (!calls?.length) return null;
  return (
    calls.find((call) => {
      if (call.completedAt || !call.sessionId || !OPEN_CALL_STATUSES.has(call.status)) {
        return false;
      }
      const startedAt = new Date(call.createdAt).getTime();
      if (Number.isFinite(startedAt) && now.getTime() - startedAt > MAX_ACTIVE_CALL_AGE_MS) {
        return false; // stranded row, not a live call
      }
      return true;
    }) ?? null
  );
}
