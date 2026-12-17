/**
 * Live-call helpers for the Clinical Monitoring tab: which sessions count as
 * "live now", how they order (live pinned first, newest first), and how a call
 * phase renders as a label.
 */

interface LiveOrderableSession {
  updatedAt: string;
  clinicalMonitoring: {
    live: boolean;
    liveNow?: boolean;
    phase?: string | null;
  };
}

/** A call in flight right now (explicit signal, with the recency flag as fallback). */
export function isSessionLiveNow(session: LiveOrderableSession): boolean {
  return session.clinicalMonitoring.liveNow ?? session.clinicalMonitoring.live;
}

/**
 * Live sessions pinned first (newest first within the live group); the rest
 * keep their incoming order.
 */
export function sortSessionsLiveFirst<T extends LiveOrderableSession>(sessions: T[]): T[] {
  const live = sessions
    .filter((session) => isSessionLiveNow(session))
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  const rest = sessions.filter((session) => !isSessionLiveNow(session));
  return [...live, ...rest];
}

const PHASE_LABELS: Record<string, string> = {
  greeting: 'Greeting',
  assessment: 'Assessment',
  behavioral: 'Behavioral',
  coaching: 'Coaching',
  wrap_up: 'Wrap-up',
};

/** Human label for a staged-flow call phase; null when unknown. */
export function formatCallPhase(phase: string | null | undefined): string | null {
  if (!phase) {
    return null;
  }
  return PHASE_LABELS[phase] ?? phase.replace(/_/g, ' ');
}
