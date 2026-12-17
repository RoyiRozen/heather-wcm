/**
 * Live call supervision: truthful status words, shared by the API (tests,
 * notifications) and the clinician dashboard. Pure and browser-safe.
 *
 * Three signals are never merged into one claim:
 *   1. lifecycle (the phone call, from Twilio status and durable transitions),
 *   2. mediaState (our audio link to the call),
 *   3. the viewer's own live-updates connection (dashboard socket).
 * A lost link or a lost socket reads as "not confirmed", never as "ended" or
 * "still connected". User-facing copy uses no em dashes.
 */
import type { CallLifecycle, MediaState, ObservedOutcome, SupervisedCallView } from './types';
import { isTerminalLifecycle } from './types';

export type StatusTone = 'live' | 'pending' | 'ended' | 'problem';

export interface DisplayStatus {
  label: string;
  detail: string | null;
  tone: StatusTone;
  /** The call may still be on the line (controls such as End Call apply). */
  live: boolean;
  terminal: boolean;
}

/** Media silence longer than this while "in progress" is shown as a problem. */
// The bridge touches media every 10 s and the card refreshes it by its 15 s
// poll: 45 s leaves margin for both (and a small clock difference).
export const MEDIA_STALE_MS = 45_000;

type StatusInput = Pick<
  SupervisedCallView,
  'lifecycle' | 'mediaState' | 'mediaLastSeenAt' | 'endRequest' | 'observedOutcome' | 'endLastError'
>;

function agoLabel(iso: string | null, nowMs: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const seconds = Math.max(0, Math.round((nowMs - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} min ago`;
}

const OUTCOME_LABELS: Readonly<Record<ObservedOutcome, string>> = {
  completed: 'Call ended',
  ended_by_care_team: 'Ended by the care team',
  dropped: 'Call dropped',
  no_answer: 'No answer',
  busy: 'Line busy',
  failed: 'Call failed',
  canceled: 'Call cancelled',
  uncertain: 'Call status not confirmed',
};

export function observedOutcomeLabel(outcome: ObservedOutcome | null | undefined): string | null {
  return outcome ? OUTCOME_LABELS[outcome] ?? null : null;
}

function terminalLabel(lifecycle: CallLifecycle, outcome: ObservedOutcome | null, endedByCareTeam: boolean): string {
  if (outcome && outcome !== 'uncertain') return OUTCOME_LABELS[outcome];
  if (endedByCareTeam && (lifecycle === 'completed' || lifecycle === 'canceled')) return OUTCOME_LABELS.ended_by_care_team;
  switch (lifecycle) {
    case 'no_answer':
      return OUTCOME_LABELS.no_answer;
    case 'busy':
      return OUTCOME_LABELS.busy;
    case 'failed':
      return OUTCOME_LABELS.failed;
    case 'canceled':
      return OUTCOME_LABELS.canceled;
    default:
      return OUTCOME_LABELS.completed;
  }
}

function mediaLost(media: MediaState, lastSeenIso: string | null, nowMs: number): boolean {
  if (media !== 'connected') return true;
  if (!lastSeenIso) return false;
  const at = Date.parse(lastSeenIso);
  return Number.isFinite(at) && nowMs - at > MEDIA_STALE_MS;
}

/** The status line for a supervised call, from authoritative fields only. */
export function describeCallStatus(call: StatusInput, nowMs: number): DisplayStatus {
  const { lifecycle } = call;
  if (isTerminalLifecycle(lifecycle)) {
    const endedByCareTeam = call.endRequest?.reason === 'care_team';
    return { label: terminalLabel(lifecycle, call.observedOutcome, endedByCareTeam), detail: null, tone: 'ended', live: false, terminal: true };
  }
  const endBy = call.endRequest?.requestedByName ? ` (requested by ${call.endRequest.requestedByName})` : '';
  switch (lifecycle) {
    case 'requested':
      return { label: 'Preparing the call', detail: null, tone: 'pending', live: false, terminal: false };
    case 'dialing':
      return { label: 'Dialing', detail: null, tone: 'pending', live: true, terminal: false };
    case 'ringing':
      return { label: 'Ringing', detail: null, tone: 'pending', live: true, terminal: false };
    case 'in_progress': {
      if (mediaLost(call.mediaState, call.mediaLastSeenAt, nowMs)) {
        const seen = agoLabel(call.mediaLastSeenAt, nowMs);
        return {
          label: 'Audio link interrupted, checking the call',
          detail: seen ? `Last heard from the call ${seen}.` : null,
          tone: 'problem',
          live: true,
          terminal: false,
        };
      }
      return { label: 'On the call', detail: null, tone: 'live', live: true, terminal: false };
    }
    case 'ending':
      return {
        label: call.endRequest ? `Ending the call${endBy}` : 'Wrapping up',
        detail:
          call.endRequest && call.endLastError
            ? 'The hang-up did not go through yet. Waiting for the phone system to confirm the call ended.'
            : 'Waiting for the phone system to confirm the call ended.',
        tone: 'pending',
        live: true,
        terminal: false,
      };
    case 'uncertain': {
      const seen = agoLabel(call.mediaLastSeenAt, nowMs);
      if (call.endRequest) {
        return {
          label: 'Ending not confirmed yet',
          detail: call.endLastError
            ? 'The phone system did not confirm the hang-up. We are still checking.'
            : 'We asked the phone system to end the call and are waiting for confirmation.',
          tone: 'problem',
          live: true,
          terminal: false,
        };
      }
      return {
        label: 'Connection lost, call status not confirmed',
        detail: seen ? `Last heard from the call ${seen}.` : null,
        tone: 'problem',
        live: true,
        terminal: false,
      };
    }
    default:
      return { label: 'Call status not confirmed', detail: null, tone: 'problem', live: true, terminal: false };
  }
}

/** The viewer's live-updates line. Separate from the call status on purpose. */
export function describeUpdatesConnection(state: 'live' | 'reconnecting' | 'polling' | 'offline'): string | null {
  switch (state) {
    case 'live':
      return null;
    case 'reconnecting':
      return 'Live updates paused, reconnecting. The call status shown is the last one received.';
    case 'polling':
      return 'Live updates unavailable, refreshing every few seconds.';
    default:
      return 'Live updates are offline. Refresh the page to check the call.';
  }
}
