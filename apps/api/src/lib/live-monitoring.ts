/**
 * Live voice-session monitoring helpers.
 *
 * Powers the "Live now" affordance on the Clinical Monitoring tab: which
 * transcripts belong to calls that are in flight RIGHT NOW, and (when the call
 * is being served by this process) which conversation phase the call is in.
 *
 * Two sources are merged:
 *  - `streaming_sessions` rows with status='active' (DB truth, survives
 *    restarts and covers other instances) — but the row stores no transcript
 *    link and no phase.
 *  - In-process session snapshots from the realtime voice server (exact
 *    transcriptId + current promptPhase), registered here via a provider so
 *    the admin routes don't have to know about the voice server instance.
 */

export interface LiveVoiceSessionSnapshot {
  /** streaming_sessions.id for the in-flight call. */
  sessionId: string;
  transcriptId: string | null;
  patientId: string | null;
  /** Current staged-flow phase (greeting | assessment | behavioral | coaching | wrap_up). */
  phase: string | null;
  startedAt: Date;
}

type LiveVoiceSnapshotProvider = () => LiveVoiceSessionSnapshot[];

// One provider per voice engine (Realtime and GPT-Live both serve phone calls
// in the same process). A single slot would let the second engine to boot hide
// the first engine's calls from the monitor.
const snapshotProviders = new Set<LiveVoiceSnapshotProvider>();

/** Called once by each voice server when it boots. */
export function registerLiveVoiceSnapshotProvider(provider: LiveVoiceSnapshotProvider): void {
  snapshotProviders.add(provider);
}

/** In-process live call snapshots from every engine; empty when none is running here. */
export function getLiveVoiceSnapshots(): LiveVoiceSessionSnapshot[] {
  const snapshots: LiveVoiceSessionSnapshot[] = [];
  for (const provider of snapshotProviders) {
    try {
      snapshots.push(...provider());
    } catch {
      // One engine failing to report must not blank the other's calls.
    }
  }
  return snapshots;
}

export interface ActiveStreamingSessionLike {
  id: string;
  patientId: string | null;
  startedAt: Date;
}

export interface LiveTranscriptInfo {
  sessionId: string;
  phase: string | null;
  patientId: string | null;
  startedAt: Date;
}

export interface LiveTranscriptIndex {
  /** transcriptId -> live call info for every live call we could link to a transcript. */
  byTranscriptId: Map<string, LiveTranscriptInfo>;
  /**
   * DB-active sessions with no in-process snapshot (other instance / restart);
   * the caller may still resolve these to a transcript by patient recency.
   */
  unresolved: ActiveStreamingSessionLike[];
}

/**
 * Merge DB-active streaming sessions with in-process snapshots into a
 * transcript-keyed live index. In-process sessions whose DB row hasn't been
 * flipped to 'active' yet (status flip races the first transcript write) still
 * count as live.
 */
export function buildLiveTranscriptIndex(
  activeSessions: ActiveStreamingSessionLike[],
  snapshots: LiveVoiceSessionSnapshot[]
): LiveTranscriptIndex {
  const snapshotBySessionId = new Map(snapshots.map((snapshot) => [snapshot.sessionId, snapshot]));
  const byTranscriptId = new Map<string, LiveTranscriptInfo>();
  const unresolved: ActiveStreamingSessionLike[] = [];

  for (const session of activeSessions) {
    const snapshot = snapshotBySessionId.get(session.id);
    if (snapshot?.transcriptId) {
      byTranscriptId.set(snapshot.transcriptId, {
        sessionId: session.id,
        phase: snapshot.phase ?? null,
        patientId: snapshot.patientId ?? session.patientId ?? null,
        startedAt: session.startedAt,
      });
    } else {
      unresolved.push(session);
    }
  }

  const activeIds = new Set(activeSessions.map((session) => session.id));
  for (const snapshot of snapshots) {
    if (
      !activeIds.has(snapshot.sessionId) &&
      snapshot.transcriptId &&
      !byTranscriptId.has(snapshot.transcriptId)
    ) {
      byTranscriptId.set(snapshot.transcriptId, {
        sessionId: snapshot.sessionId,
        phase: snapshot.phase ?? null,
        patientId: snapshot.patientId ?? null,
        startedAt: snapshot.startedAt,
      });
    }
  }

  return { byTranscriptId, unresolved };
}
