/**
 * Live call hints' pure halves: folding a socket event into what is on
 * screen, when to check back, and the words for "how fresh". No DOM.
 */
import type { CallHintsUpdateEvent, LiveCallHints } from '../../api/call-hints';

function isView(event: CallHintsUpdateEvent): event is LiveCallHints {
  return (
    typeof event.patientId === 'string' &&
    typeof event.sessionId === 'string' &&
    typeof event.startedAt === 'string' &&
    typeof event.updatedAt === 'string' &&
    Array.isArray(event.hints)
  );
}

/**
 * The view to show after a live event, or null to ignore it (another patient,
 * a malformed payload, or an older call arriving after a newer one).
 */
export function applyLiveHintsEvent(
  current: LiveCallHints | null,
  event: CallHintsUpdateEvent | null | undefined,
  patientId: string
): LiveCallHints | null {
  if (!event || event.patientId !== patientId || !isView(event)) return null;
  if (current && current.sessionId !== event.sessionId) {
    if (Date.parse(event.startedAt) < Date.parse(current.startedAt)) return null;
  } else if (current && Date.parse(event.updatedAt) < Date.parse(current.updatedAt)) {
    return null;
  }
  const view: LiveCallHints & { organizationId?: unknown } = { ...event };
  delete view.organizationId;
  return view;
}

/**
 * How long until the card checks back. The socket carries the live updates;
 * polling covers a dropped socket (its fallback mode does not replay these).
 */
export function nextHintsPollDelayMs(view: LiveCallHints | null): number {
  return view?.live ? 8_000 : 30_000;
}

/** "just now" / "1 min ago" / "4 min ago". */
export function freshnessLabel(iso: string, nowMs: number): string {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now';
  return `${minutes} min ago`;
}
