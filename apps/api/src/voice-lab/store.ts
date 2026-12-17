import { randomUUID } from 'crypto';
import type { PlaygroundVoiceAgentProfile } from '../lib/playground-voice-profile';

export type VoiceLabInterruptionMode = 'speech_started' | 'realtime_confirmed';
export type VoiceLabNoiseReduction = 'off' | 'near_field' | 'far_field';

export type VoiceLabCallStatus =
  | 'queued'
  | 'initiated'
  | 'ringing'
  | 'in-progress'
  | 'completed'
  | 'busy'
  | 'failed'
  | 'no-answer'
  | 'canceled';

export interface VoiceLabTranscriptTurn {
  id: string;
  speaker: 'agent' | 'human' | 'system';
  text: string;
  at: string;
}

export interface VoiceLabToolLog {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result: Record<string, unknown>;
  at: string;
}

export interface VoiceLabCallSummary {
  id: string;
  to: string;
  status: VoiceLabCallStatus;
  createdAt: string;
  updatedAt: string;
  callSid: string | null;
  openAiCallId: string | null;
  streamSid: string | null;
  transcript: VoiceLabTranscriptTurn[];
  toolLogs: VoiceLabToolLog[];
  bookedSlotLabel: string | null;
  error: string | null;
  mode: 'scenario' | 'simple_playground';
  transport: 'media_stream' | 'sip';
  agentProfile: PlaygroundVoiceAgentProfile | 'scenario';
  patientId: string | null;
  interruptionMode: VoiceLabInterruptionMode;
  noiseReduction: VoiceLabNoiseReduction;
}

export interface VoiceLabPendingSlot {
  slotId: string;
  label: string;
  day: string;
  timeWindow: string;
}

interface VoiceLabSessionRecord extends VoiceLabCallSummary {
  pendingSlots: VoiceLabPendingSlot[];
  prompt: string;
  toolsEnabled: boolean;
}

class VoiceLabStore {
  private sessions = new Map<string, VoiceLabSessionRecord>();

  createSession(
    to: string,
    options: {
      mode?: 'scenario' | 'simple_playground';
      prompt?: string;
      toolsEnabled?: boolean;
      transport?: 'media_stream' | 'sip';
      agentProfile?: PlaygroundVoiceAgentProfile | 'scenario';
      patientId?: string | null;
      interruptionMode?: VoiceLabInterruptionMode;
      noiseReduction?: VoiceLabNoiseReduction;
    } = {}
  ): VoiceLabSessionRecord {
    const now = new Date().toISOString();
    const session: VoiceLabSessionRecord = {
      id: randomUUID(),
      to,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      callSid: null,
      openAiCallId: null,
      streamSid: null,
      transcript: [],
      toolLogs: [],
      bookedSlotLabel: null,
      pendingSlots: [],
      error: null,
      mode: options.mode || 'scenario',
      transport: options.transport || 'media_stream',
      agentProfile: options.agentProfile || 'scenario',
      patientId: options.patientId || null,
      interruptionMode: options.interruptionMode || 'speech_started',
      noiseReduction: options.noiseReduction || 'off',
      prompt: options.prompt || '',
      toolsEnabled: options.toolsEnabled ?? true,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  getSession(sessionId: string): VoiceLabSessionRecord | null {
    return this.sessions.get(sessionId) ?? null;
  }

  getSummary(sessionId: string): VoiceLabCallSummary | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    return {
      id: session.id,
      to: session.to,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      callSid: session.callSid,
      openAiCallId: session.openAiCallId,
      streamSid: session.streamSid,
      transcript: session.transcript,
      toolLogs: session.toolLogs,
      bookedSlotLabel: session.bookedSlotLabel,
      error: session.error,
      mode: session.mode,
      transport: session.transport,
      agentProfile: session.agentProfile,
      patientId: session.patientId,
      interruptionMode: session.interruptionMode,
      noiseReduction: session.noiseReduction,
    };
  }

  findByCallSid(callSid: string): VoiceLabSessionRecord | null {
    for (const session of this.sessions.values()) {
      if (session.callSid === callSid) {
        return session;
      }
    }
    return null;
  }

  setCallSid(sessionId: string, callSid: string) {
    this.update(sessionId, { callSid });
  }

  setOpenAiCallId(sessionId: string, openAiCallId: string) {
    this.update(sessionId, { openAiCallId });
  }

  setStreamSid(sessionId: string, streamSid: string) {
    this.update(sessionId, { streamSid, status: 'in-progress' });
  }

  setPendingSlots(sessionId: string, pendingSlots: VoiceLabPendingSlot[]) {
    this.update(sessionId, { pendingSlots });
  }

  getPendingSlots(sessionId: string): VoiceLabPendingSlot[] {
    return this.sessions.get(sessionId)?.pendingSlots ?? [];
  }

  setBookedSlot(sessionId: string, label: string) {
    this.update(sessionId, {
      bookedSlotLabel: label,
      pendingSlots: [],
    });
  }

  appendTranscript(sessionId: string, speaker: 'agent' | 'human' | 'system', text: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    session.transcript.push({
      id: randomUUID(),
      speaker,
      text: trimmed,
      at: new Date().toISOString(),
    });
    session.updatedAt = new Date().toISOString();
  }

  appendToolLog(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    result: Record<string, unknown>
  ) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    session.toolLogs.push({
      id: randomUUID(),
      name,
      arguments: args,
      result,
      at: new Date().toISOString(),
    });
    session.updatedAt = new Date().toISOString();
  }

  updateStatus(sessionId: string, status: VoiceLabCallStatus, error?: string | null) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.update(sessionId, {
      status,
      error: error === undefined ? session.error : error,
    });
  }

  listRecent(limit = 10): VoiceLabCallSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((session) => this.getSummary(session.id))
      .filter((session): session is VoiceLabCallSummary => Boolean(session));
  }

  private update(sessionId: string, patch: Partial<VoiceLabSessionRecord>) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    Object.assign(session, patch, { updatedAt: new Date().toISOString() });
  }
}

export const voiceLabStore = new VoiceLabStore();
