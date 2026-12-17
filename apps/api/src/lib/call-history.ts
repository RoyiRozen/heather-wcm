import type { VoiceCallEndReason } from './voice-call-end-reason';

export interface PatientCallHistoryEntry {
  callSid: string | null;
  sessionId: string | null;
  status: string;
  duration: number | null;
  initiatedBy: string | null;
  direction: string | null;
  createdAt: Date;
  completedAt: Date | null;
  escalationsTriggered: number | null;
  transcriptId: string | null;
  endReason: VoiceCallEndReason | null;
  endDetail: string | null;
}

interface CallRecordLike {
  twilioCallSid: string;
  callStatus: string;
  duration?: number | null;
  initiatedBy?: string | null;
  createdAt: Date;
  completedAt?: Date | null;
  escalationsTriggered?: number | null;
  transcriptId?: string | null;
}

interface StreamingSessionLike {
  id: string;
  callSid?: string | null;
  transcriptId?: string | null;
  status: string;
  direction: string;
  startedAt: Date;
  endedAt?: Date | null;
  endReason?: string | null;
  endDetail?: string | null;
}

function providerStatusForSession(status: string): string {
  switch (status) {
    case 'active':
      return 'in-progress';
    case 'connecting':
      return 'queued';
    case 'failed':
    case 'fallback_mode':
      return 'failed';
    case 'voicemail':
      return 'completed';
    case 'no-answer':
    case 'busy':
      return status;
    default:
      return 'completed';
  }
}

function inferredEndReason(status: string): VoiceCallEndReason | null {
  if (status === 'voicemail') return 'voicemail';
  if (status === 'no-answer' || status === 'busy') return 'no_contact';
  if (status === 'failed' || status === 'fallback_mode') return 'provider_failure';
  if (status === 'completed') return 'completed';
  return null;
}

export function buildPatientCallHistory(
  callRecords: CallRecordLike[],
  streamingSessions: StreamingSessionLike[]
): PatientCallHistoryEntry[] {
  const sessionsWithoutCallSid = streamingSessions.filter((session) => !session.callSid);
  const sessionByCallSid = new Map(
    streamingSessions
      .filter((session): session is StreamingSessionLike & { callSid: string } => !!session.callSid)
      .map((session) => [session.callSid, session])
  );
  const entries: PatientCallHistoryEntry[] = callRecords.map((call) => {
    const session = sessionByCallSid.get(call.twilioCallSid);
    sessionByCallSid.delete(call.twilioCallSid);
    return {
      callSid: call.twilioCallSid,
      sessionId: session?.id ?? null,
      status: call.callStatus,
      duration: call.duration ?? null,
      initiatedBy: call.initiatedBy ?? null,
      direction: session?.direction ?? null,
      createdAt: call.createdAt,
      completedAt: call.completedAt ?? session?.endedAt ?? null,
      escalationsTriggered: call.escalationsTriggered ?? null,
      transcriptId: call.transcriptId ?? session?.transcriptId ?? null,
      endReason:
        (session?.endReason as VoiceCallEndReason | null | undefined) ??
        inferredEndReason(session?.status ?? call.callStatus) ??
        inferredEndReason(call.callStatus),
      endDetail: session?.endDetail ?? null,
    };
  });

  for (const session of [...sessionByCallSid.values(), ...sessionsWithoutCallSid]) {
    entries.push({
      callSid: session.callSid ?? null,
      sessionId: session.id,
      status: providerStatusForSession(session.status),
      duration:
        session.endedAt
          ? Math.max(0, Math.round((session.endedAt.getTime() - session.startedAt.getTime()) / 1000))
          : null,
      initiatedBy: null,
      direction: session.direction,
      createdAt: session.startedAt,
      completedAt: session.endedAt ?? null,
      escalationsTriggered: null,
      transcriptId: session.transcriptId ?? null,
      endReason:
        (session.endReason as VoiceCallEndReason | null | undefined) ??
        inferredEndReason(session.status),
      endDetail: session.endDetail ?? null,
    });
  }

  return entries.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
}
