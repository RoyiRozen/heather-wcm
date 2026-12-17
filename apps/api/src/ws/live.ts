/**
 * GPT-Live-1 phone engine (`/ws/voice-live`).
 *
 * The second voice engine beside `ws/realtime.ts`. Twilio streams the call here
 * when `resolveVoiceEngine` chose `live` for the session (see
 * `lib/voice-engine.ts`); every other call stays on the Realtime engine, which
 * remains the default and the rollback.
 *
 * What is SHARED with the Realtime engine (same functions, not copies), so a
 * clinical behavior cannot differ between engines by accident:
 *  - session enrichment (`voice/session-enrichment.ts`): who the patient is,
 *    call state, protocol, destination label, modules, phase config, agenda;
 *  - the prompt builders: the backend prompt is `buildRealtimeAutoInstructions`
 *    with `target: 'live_backend'`, composed from the same inputs the Realtime
 *    engine re-sends on every config change;
 *  - every tool: the backend's calls run through `llmRouter.onFunctionCall`
 *    (weight, meds, escalation + paging, identity, appointments, end);
 *  - the 9-1-1 safety net, the transfer, and the post-call fan-out
 *    (`voice/emergency-referral-net.ts`, `voice/call-transfer.ts`,
 *    `voice/call-finalize.ts`).
 *
 * What is DIFFERENT, because GPT-Live works differently (verified 2026-09-25,
 * `docs/GPT_LIVE_PROTOCOL_NOTES.md`):
 *  - Two models. The voice model's prompt is immutable and PHI-free
 *    (`buildLiveVoicePrompt`); the delegated backend holds the chart and the
 *    tools, and is the only part that can be updated mid-call. Everything the
 *    Realtime engine does by rewriting its prompt, this engine does by updating
 *    the backend (`pushBackendConfig`) at the same triggers.
 *  - No turn control. The voice model decides when to speak and stops itself
 *    on barge-in, so none of the Realtime engine's response queues, barge-in
 *    debounce, playback-tail grace, dead-air watchdog or silent-turn retry
 *    exist here. Output audio is paced at real time, silence included.
 *  - No turn-done events. Transcripts are ~200 ms fragments from both
 *    speakers; `TranscriptLedger` groups them into turns, and everything that
 *    acts on a turn (router, transcript row, 9-1-1 net, second reader, ack
 *    dedupe) acts on a CLOSED turn, never a fragment.
 *  - Voice-model appends are permanent (a live probe obeyed "say banana" for
 *    the rest of the call), so the only appends sent are durable truths.
 *
 * Deliberately not ported (documented in `docs/GPT_LIVE_RUN_NOTES.md`):
 * Cartesia and the TTS pipeline, transcription hints (the API has none),
 * turn_metrics (no TurnManager), the triage_tool listener's late-resolution
 * hand-off, and voice developer mode.
 */

import WebSocket, { WebSocketServer } from 'ws';
import { IncomingMessage } from 'http';
import { createHash } from 'crypto';

import { createLogger, runWithLogContext } from '../../../../packages/common/src/logger';
import { runWithVoiceCallContext } from '../lib/voice-log-context';
import { GptLiveClient } from '../../../../packages/transport/src/live-client';
import { mulawFrameRms } from '../../../../packages/transport/src/mulaw';
import type { LiveInitialItem } from '../../../../packages/common/src/live-types';
import type {
  TwilioMediaStreamMessage,
  TwilioMediaStart,
  TwilioMediaStop,
} from '../../../../packages/common/src/realtime-types';
import { HFPromptBuilder } from '../../../../packages/models/src/prompt-builder';
import { buildLiveVoicePrompt } from '../../../../packages/models/src/live-voice-prompt';
import { LLMStreamRouter } from '../llm/streamRouter';
import { EscalationListenerAgent } from '../llm/escalation-listener';
import { BackgroundActionAgent } from '../llm/background-action-agent';
import { buildAgendaCoverageLead } from '../lib/voice-stage-context';
import {
  ED_CONVERSATION_STARTED_DIRECTIVE,
  resolveVoiceProtocol,
  type VoiceEscalationMode,
  type VoicePhaseConfigSet,
  type VoiceProtocol,
} from '../lib/voice-phase-config';
import { attachCallTaskTracker } from '../lib/call-tasks/tracker';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import type { ToolInstructionName } from '../../../../packages/models/src/prompt-builder';
import { buildLiveBackendConfig, type LiveBackendConfig } from '../lib/live-backend-config';
import { buildLiveGateFallbackTools } from '../lib/voice-phase-config';
import { buildScreeningAnnouncement, detectCarrierScreeningPrompt, SCREENING_DETECTION_MAX_USER_TURNS } from '../lib/carrier-call-screening';
import { resolveHeatherEscalationMode } from '../lib/heather-production-config';
import {
  isAwaitingCallerFirstTurn,
  resolveStreamVoiceGreetingMode,
  type VoiceGreetingMode,
} from '../lib/voice-greeting-mode';
import { isIdentityGateEnabled, isIdentityGateEnabledForCall } from '../../../../packages/common/src/voice-vad-config';
import {
  buildNoiseGuardCallSummary,
  isVoiceNoiseGuardForCall,
  NOISE_FRAGMENT_PROMPT_BLOCK,
  NOISE_GUARD_SUMMARY_EVENT,
} from '../lib/voice-noise-guard';
import { attachCallHintTracker, endCallHintsForSession } from '../lib/call-hints/tracker';
import { attachRecordingDisclosureTracker, recordingDisclosureForCall } from '../lib/recording-disclosure';
import { recordingDisclosureLine, withRecordingDisclosurePrompt } from '../../../../packages/triage/src/recording-disclosure';
import { NURSE_LINE_FALLBACK_OPENING } from '../lib/nurse-line/twiml';
import { applyInCallTextToDirectives, SEND_TEXT_MESSAGE_TOOL_NAME } from '../../../../packages/triage/src/in-call-text/core';
import { isInCallTextEnabled } from '../../../../packages/triage/src/in-call-text/settings';
import { createInCallTextPorts, InCallTextSession, startInCallTextForCall } from '../lib/in-call-text';
import { numbersEntriesFor } from '../lib/where-to-go';
import { DISCHARGE_PHOTO_TOOL_NAMES } from '../../../../packages/triage/src/discharge-photos/tool-schemas';
import {
  TRIAGE_IN_ED_PROMPT_BLOCK,
  TRIAGE_LIVE_PROMPT_BLOCK,
  withTriageDecisionTool,
} from '../../../../packages/triage/src/triage-decision/tool';
import { isTriageDecisionLiveForCall, isTriageInEdRuleForCall } from '../lib/triage-decision/activation';
import { triageDecisionMode, triageLiveToolWaitMs } from '../lib/triage-decision/settings';
import { getToolCallTimeoutMs } from '../voice-live/tool-timeout';
import { voiceStreamRegistry } from '../lib/voice-stream-resume';
import { recordLlmUsage, usageFromResponses } from '../../../../packages/models/src/llm-usage';
import {
  buildCallCapGoodbyeInstruction,
  computeCallCapSchedule,
  getVoiceMaxCallSeconds,
} from '../../../../packages/common/src/call-length-cap';
import { buildEdDispositionLockBlock, buildEdOpeningLine, buildEdTeachBackSessionStagePrompt } from '../lib/ed-discharge-protocol.draft';
import { ED_IDENTITY_GATE_OPENING } from '../lib/voice-phase-config';
import { WOUND_CARE_VARIANT } from '../../../../packages/storage/src/lib/call-zero-touchpoint';
import { resolveSinceLastAtHomeCall } from '../voice/session-enrichment';
import { toolRunsChestCheck } from '../lib/ed-knowledge/prompt';
import { isTextsOnlyContactPreferencesTool } from '../../../../packages/triage/src/contact-preferences-tool';
import { teachBackV3SchemaOnCall } from '../lib/teach-back-v3/schema-on-call';
import { isEdWhereToGoEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import {
  ED_DESTINATION_FIDELITY_RULE,
  buildEmergencyInstructionSettledBlock,
  isEdEmergencyLimitsEnabled,
  type EmergencyReply,
} from '../../../../packages/triage/src/emergency-instruction-limit';
import { ensureAssessmentWeightContext } from '../lib/voice-weight-context';
import type { WeightSnapshot } from '../../../../packages/triage/src/weight-log-evaluation';
import {
  inferVoiceCallEndReason,
  streamingStatusForEndReason,
  type VoiceCallEndReason,
} from '../lib/voice-call-end-reason';
import { mentionsEscalationDestination, type DestinationLabel } from '../../../../packages/triage/src/escalation-destination-label';
import type { CaregiverPrimaryContext } from '../lib/caregiver-primary-context';
import { getSecondReaderRunner } from '../../../../packages/triage/src/second-reader-runner';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import {
  registerLiveVoiceSnapshotProvider,
  type LiveVoiceSessionSnapshot,
} from '../lib/live-monitoring';
import {
  buildSessionEnrichment,
  resolveSessionVoiceLane,
  type SessionEnrichmentData,
  type VoiceProtocolSource,
} from '../voice/session-enrichment';
import { finalizeVoiceCallRecords, transcriptHasPatientTurn } from '../voice/call-finalize';
import { ensureEmergencyReferralEscalation } from '../voice/emergency-referral-net';
import { executeVoiceCallTransfer } from '../voice/call-transfer';
import { TranscriptLedger, type LedgerTurn } from '../voice-live/transcript-ledger';
import { DelegationBridge } from '../voice-live/delegation-bridge';
import { EdgeVad } from '../voice-live/edge-vad';
import {
  escalationAlreadyAnnounced,
  greetNowInbound,
  identityFailedSecureClose,
  identityVerifiedFacts,
  startContext,
  type LiveAppend,
  callCapGoodbye,
} from '../voice-live/live-appends';
import { v4 as uuidv4 } from 'uuid';

const logger = createLogger('live-ws');

function envInt(name: string, fallback: number, min = 0): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

const LIVE_MODEL = () => process.env.OPENAI_LIVE_MODEL?.trim() || 'gpt-live-1.1';
const LIVE_VOICE = () => process.env.OPENAI_LIVE_VOICE?.trim() || 'marin';
const LIVE_BACKEND_MODEL = () => process.env.OPENAI_LIVE_BACKEND_MODEL?.trim() || 'gpt-5.6-terra';
const LIVE_BACKEND_MAX_OUTPUT_TOKENS = () => envInt('OPENAI_LIVE_BACKEND_MAX_OUTPUT_TOKENS', 400, 50);
/** Overrides the low/medium default the backend config chooses. */
const LIVE_BACKEND_REASONING_OVERRIDE = () => {
  const v = process.env.OPENAI_LIVE_BACKEND_REASONING?.trim().toLowerCase();
  return v === 'none' || v === 'minimal' || v === 'low' || v === 'medium' || v === 'high'
    ? v
    : undefined;
};

/** Same knobs as the Realtime engine where the concept carries over. */
const MAX_RECONNECTS = () => envInt('VOICE_OPENAI_MAX_RECONNECTS', 5, 1);
const END_WATCHDOG_MS = () => envInt('VOICE_END_WATCHDOG_MS', 8000, 1);
const MAX_BUFFERED_INBOUND = () => envInt('VOICE_MAX_BUFFERED_INBOUND_CHUNKS', 250, 1);
const TWILIO_PING_MS = () => envInt('VOICE_TWILIO_WS_PING_INTERVAL_MS', 5000, 1000);
/**
 * How long session.start waits for the fast enrichment. The Realtime engine
 * never answers before enrichment is applied, and the immutable voice prompt
 * needs it (returning opening, unknown caller, screening name), so the default
 * is generous; inbound audio is buffered meanwhile. Past it the call starts
 * with the static gate tools and is updated when enrichment lands.
 */
const ENRICHMENT_START_BUDGET_MS = () => envInt('VOICE_LIVE_ENRICHMENT_BUDGET_MS', 8000, 100);
/** Extra wait for the patient-row lane read once the enrichment budget is spent. */
const RECORD_LANE_GRACE_MS = 250;
/** After the end is scheduled, Heather must be quiet this long before we hang up. */
const END_QUIET_MS = () => envInt('VOICE_LIVE_END_QUIET_MS', 1200, 100);
/** Minimum wait after the end is scheduled, so a final goodbye can start. */
const END_MIN_GRACE_MS = () => envInt('VOICE_LIVE_END_MIN_GRACE_MS', 1500, 0);
/** Inbound: if Heather has not spoken this long after start, tell her to greet. */
const INBOUND_GREET_FALLBACK_MS = () => envInt('VOICE_LIVE_INBOUND_GREET_FALLBACK_MS', 1500, 0);
/** A mark every N ms of forwarded audio, for playback accounting. */
const MARK_EVERY_MS = 500;
/** Normalized µ-law RMS above which an output frame counts as speech (silence is exactly 0). */
const SPEECH_RMS = 0.005;
/** Wider than the ledger default: gpt-live-1 leaves 600–800 ms gaps inside one sentence. */
const LIVE_TURN_GAP_MS = () => envInt('VOICE_LIVE_TURN_GAP_MS', 1000, 100);

/** The tool names the shared prompt builder knows how to describe (mirrors realtime.ts). */
const RENDERABLE_TOOL_NAMES = new Set<ToolInstructionName>([
  'verify_patient_identity',
  'create_escalation',
  'create_scheduled_appointment',
  'log_daily_weight',
  'log_medication_adherence',
  'query_patient_education',
  'query_clinical_knowledge',
  'get_patient_context',
  'get_patient_memory_topic',
  'select_motivational_strategy',
  'build_motivational_question',
  'send_care_team_summary',
  'end_conversation',
]);

const ESCALATION_ACKNOWLEDGED_DIRECTIVE =
  'You have already told the patient their care team is being alerted about this concern. Do NOT say you are alerting or notifying the care team again, and do not repeat phrases like "alerting my care team now". If the patient explicitly asks, you may confirm once that the team has been alerted; otherwise keep going without re-announcing the alert.';

interface LiveSessionState {
  id: string;
  callSid: string;
  streamSid: string;
  twilioWs: WebSocket;
  startedAt: Date;
  isActive: boolean;
  stopRequested: boolean;
  endReason?: VoiceCallEndReason;
  endDetail?: string;

  // --- GPT-Live connection ---
  client: GptLiveClient | null;
  liveReady: boolean;
  /** True once we asked the session to close; an unrequested close reconnects. */
  closingLive: boolean;
  reconnectCount: number;
  voicePrompt?: string;
  voicePromptResumed?: string;
  backendConfig?: LiveBackendConfig;
  /** Last `session.update` in flight; the delegation bridge awaits it before resuming the backend. */
  pendingBackendUpdate: Promise<void>;
  lastBackendSignature?: string;
  /** Live usage seconds from sessions that already closed (reconnects). */
  closedUsageSeconds: number;
  /** The client whose usage is already in closedUsageSeconds (lost before cleanup). */
  usageCountedFor?: GptLiveClient | null;
  /** Last nested backend `response.completed`, and when the end_conversation result went back. */
  lastBackendCompletedAt?: number;
  endResultSubmittedAt?: number;
  pendingInboundAudio: string[];

  // --- shared conversation machinery ---
  ledger: TranscriptLedger;
  bridge?: DelegationBridge;
  llmRouter: LLMStreamRouter;
  escalationListener: EscalationListenerAgent;
  backgroundAgent: BackgroundActionAgent;
  edgeVad?: EdgeVad;
  ledgerTimer?: NodeJS.Timeout;
  keepAliveTimer?: NodeJS.Timeout;

  // --- call facts (mirrors the Realtime engine's session state) ---
  direction: 'inbound' | 'outbound';
  greetingMode: VoiceGreetingMode;
  awaitingCallerFirstTurn: boolean;
  heatherEscalationMode: VoiceEscalationMode;
  useDevPatientClock: boolean;
  patientId?: string;
  transcriptId?: string;
  transcriptPatientId?: string;
  transcriptCreationPromise?: Promise<void>;
  voiceProtocol: VoiceProtocol;
  /** 'record' once the lane came from a patient row; a default never locks it. */
  voiceProtocolSource?: VoiceProtocolSource;
  /** Day-0 in-ED teach-back session; the 9-1-1 net reads it. */
  edTeachBackSession?: boolean;
  phaseConfig?: VoicePhaseConfigSet;
  identityVerified: boolean;
  isReturningCheckIn?: boolean;
  caregiverPrimary?: CaregiverPrimaryContext;
  patientFirstName?: string | null;
  clinicalStudioSession?: boolean;
  escalationDestinationLabel?: DestinationLabel;
  realtimeAutoCompactPatientSummary?: string;
  realtimeAutoCallGuidance?: string;
  realtimeAutoSafeSessionInstructions?: string;
  realtimeAutoSessionModules?: string;
  realtimeAutoPublicModules?: string;
  assessmentWeightPromptBlock?: string;
  cachedWeightSnapshot?: WeightSnapshot | null;
  dischargeDate?: string | Date | null;
  toolFollowUpDirective?: string;
  escalationCreated?: boolean;
  emergencyEscalationCreated?: boolean;
  emergencyReferralEscalated?: boolean;
  /** One-shot for the 9-1-1 net's non-paging review alert. */
  emergencyReferralReviewRaised?: boolean;
  /** The call's variant (`teach_back`, `wound_care`, ...). */
  callVariant?: string;
  /** In-call texting (IN_CALL_TEXT): the session, once started for this call. */
  inCallText?: InCallTextSession;
  inCallTextChecked?: boolean;
  /** Triage decision (TRIAGE_DECISION_MODE=live) for this call. */
  triageDecisionLive?: boolean;
  triageDecisionChecked?: boolean;
  triageInEdRule?: boolean;
  /** Voice noise guard (lib/voice-noise-guard.ts): a fragment is not an answer. */
  noiseGuard?: boolean;
  /** Nurse line: no nurse joined during the hold, so Heather takes this call. */
  nurseFallback?: boolean;
  /** Recording disclosure for this call's organization; null = not said. */
  recordingDisclosure?: { language: 'en' | 'es' } | null;
  /** ED at-home: set after Heather's own urgent/emergency escalation. */
  edDispositionLockLevel?: 'urgent' | 'emergency';
  escalationAcknowledged?: boolean;
  screeningEncounteredAt?: number;

  // --- audio accounting ---
  audioSentMs: number;
  audioPlaybackMs: number;
  msSinceLastMark: number;
  pendingMarks: Map<string, number>;
  markCounter: number;
  lastVoicedOutputAt?: number;
  firstVoicedOutputAt?: number;

  // --- end of call ---
  pendingConversationEnd: boolean;
  endScheduledAt?: number;
  endPollTimer?: NodeJS.Timeout;
  endWatchdog?: NodeJS.Timeout;
  endHardFallback?: NodeJS.Timeout;
  farewellSilenceTimer?: NodeJS.Timeout;
  lastUserTurnAt?: number;
  callCapGoodbyeTimer?: NodeJS.Timeout;
  callCapEndTimer?: NodeJS.Timeout;
  callCapBackstopTimer?: NodeJS.Timeout;
}

export class LiveVoiceServer {
  private lastSessionEndedAtMs: number | null = null;
  private wss: WebSocketServer;
  private sessions: Map<string, LiveSessionState> = new Map();
  private draining = false;

  constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    registerLiveVoiceSnapshotProvider(() => this.getLiveVoiceSessionSnapshots());
    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      let sessionId: string | null = null;
      try {
        sessionId = new URL(req.url || '', `http://${req.headers.host}`).searchParams.get('sessionId');
      } catch {
        sessionId = null;
      }
      this.handleTwilioConnection(ws, sessionId);
    });
    this.wss.on('error', (error: Error) => logger.error('Live voice WebSocket server error', error));
    logger.info('🎙️  GPT-Live Voice WebSocket Server initialized', { path: '/ws/voice-live' });
  }

  getLiveVoiceSessionSnapshots(): LiveVoiceSessionSnapshot[] {
    return Array.from(this.sessions.values()).map((s) => ({
      sessionId: s.id,
      transcriptId: s.transcriptId ?? null,
      patientId: s.patientId ?? null,
      phase: 'live',
      startedAt: s.startedAt,
    }));
  }

  handleUpgrade(request: IncomingMessage, socket: any, head: Buffer) {
    if (this.draining) {
      this.wss.handleUpgrade(request, socket, head, (ws) => ws.close(1013, 'Server shutting down'));
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => this.wss.emit('connection', ws, request));
  }

  /** When the last call on this server ended (the shutdown's after-call grace reads it). */
  getLastSessionEndedAtMs(): number | null {
    return this.lastSessionEndedAtMs;
  }

  getActiveSessions(): number {
    return this.sessions.size;
  }

  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    const start = Date.now();
    while (this.sessions.size > 0 && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 500));
    }
    this.close();
  }

  close() {
    for (const s of this.sessions.values()) {
      s.endReason ??= 'server_failure';
      s.endDetail ??= 'voice_server_closed_while_call_active';
      void this.cleanupSession(s);
    }
    this.wss.close();
  }

  private inCallContext<T>(sessionId: string | null, state: LiveSessionState | null, fn: () => T): T {
    if (state) return runWithVoiceCallContext({ sessionId: state.id, callSid: state.callSid }, fn);
    if (sessionId) return runWithVoiceCallContext({ sessionId }, fn);
    return runWithLogContext({ channel: 'voice' }, fn);
  }

  // ---------------------------------------------------------------------------
  // Twilio loop
  // ---------------------------------------------------------------------------

  private handleTwilioConnection(twilioWs: WebSocket, initialSessionId: string | null) {
    let state: LiveSessionState | null = null;
    let sessionId = initialSessionId;

    twilioWs.on('message', (data: WebSocket.Data) => {
      void this.inCallContext(sessionId, state, async () => {
        try {
          const message = JSON.parse(data.toString()) as TwilioMediaStreamMessage;
          switch (message.event) {
            case 'start': {
              sessionId ||= (message.start.customParameters as any)?.sessionId ?? null;
              if (!sessionId) {
                logger.error('Missing sessionId in both URL and start parameters');
                twilioWs.close(1008, 'Missing sessionId');
                return;
              }
              state = await this.handleStreamStart(twilioWs, sessionId, message);
              return;
            }
            case 'media': {
              if (!state || !state.isActive) return;
              const payload = message.media.payload || (message.media as any).chunk;
              if (!payload) return;
              state.edgeVad?.processFrame(payload);
              if (state.liveReady && state.client?.isOpen()) {
                try {
                  state.client.sendAudio(payload);
                } catch {
                  this.bufferInbound(state, payload);
                }
              } else {
                this.bufferInbound(state, payload);
              }
              return;
            }
            case 'mark': {
              if (!state) return;
              const duration = state.pendingMarks.get(message.mark.name);
              if (duration !== undefined) {
                state.pendingMarks.delete(message.mark.name);
                state.audioPlaybackMs += duration;
              }
              return;
            }
            case 'stop':
              if (state) await this.handleStreamStop(state, message);
              return;
            default:
              return;
          }
        } catch (error) {
          logger.error('Error processing Twilio message (live engine)', error);
        }
      });
    });

    twilioWs.on('close', (code: number, reasonBuffer: Buffer) => {
      this.inCallContext(sessionId, state, () => {
        // The live engine does not resume a broken Twilio stream yet: every end
        // (a transfer excepted, marked earlier) answers the action request with
        // a hangup, which is what a call without the resume flag does today.
        if (sessionId) voiceStreamRegistry.markServerEnded(sessionId, code || 1006, 'live_engine_no_resume');
        const reason = reasonBuffer?.length ? reasonBuffer.toString() : undefined;
        logger.warn('Twilio WebSocket closed (live engine)', { code, reason });
        if (state) {
          if (!state.endReason) {
            state.endReason = inferVoiceCallEndReason({
              hasPatientTurn: transcriptHasPatientTurn(state.llmRouter.getHistory()),
              transportFailed: code !== 1000,
            });
            state.endDetail = reason || `twilio_ws_close_${code}`;
          }
          void this.cleanupSession(state);
        }
      });
    });

    twilioWs.on('error', (error: Error) => {
      this.inCallContext(sessionId, state, () => {
        logger.error('Twilio WebSocket error (live engine)', error);
        if (state) {
          state.endReason = 'transport_failure';
          state.endDetail = error.message;
          void this.cleanupSession(state);
        }
      });
    });
  }

  private bufferInbound(state: LiveSessionState, payload: string) {
    if (state.pendingInboundAudio.length >= MAX_BUFFERED_INBOUND()) state.pendingInboundAudio.shift();
    state.pendingInboundAudio.push(payload);
  }

  private flushInbound(state: LiveSessionState) {
    if (!state.client?.isOpen() || state.pendingInboundAudio.length === 0) return;
    const chunks = state.pendingInboundAudio.splice(0);
    for (const payload of chunks) state.client.sendAudio(payload);
    logger.info('Flushed buffered inbound audio to GPT-Live', { sessionId: state.id, chunks: chunks.length });
  }

  private async handleStreamStart(
    twilioWs: WebSocket,
    sessionId: string,
    message: TwilioMediaStart
  ): Promise<LiveSessionState> {
    const { streamSid, callSid } = message.start;
    const params = (message.start.customParameters ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const callGuidance = str(params.callGuidance) ?? str(params.guidance) ?? '';
    const callVariant = str(params.callVariant);
    const useDevPatientClock = params.useDevPatientClock === 'true';
    const callerPhone = str(params.callerPhone);
    const direction: 'inbound' | 'outbound' = params.direction === 'inbound' ? 'inbound' : 'outbound';
    // Identity gate by direction: only a call that SAYS it is outbound skips
    // it; a missing parameter keeps it on.
    const identityGateDirection: 'inbound' | 'outbound' = params.direction === 'outbound' ? 'outbound' : 'inbound';
    const greetingMode = resolveStreamVoiceGreetingMode({ explicitMode: params.greetingMode as any, direction });
    const awaitingCallerFirstTurn = isAwaitingCallerFirstTurn(greetingMode);
    const heatherEscalationMode = resolveHeatherEscalationMode({
      perSessionOverride: str(params.heatherEscalationMode),
    });

    logger.info('📞 Media stream started (live engine)', {
      sessionId,
      streamSid,
      callSid,
      direction,
      greetingMode,
      callVariant,
      heatherEscalationMode,
      callflowEvent: 'live.call.started',
      voiceEngine: 'live',
    });

    const session = await streamingSessionRepository.findById(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found in database`);
    await streamingSessionRepository.update(sessionId, { callSid, status: 'active' });

    // The router keeps the conversation history, the topic checklist, the
    // identity gate and every tool; its system turn is the same lean voice
    // prompt the Realtime engine's bootstrap starts from.
    const llmRouter = new LLMStreamRouter(
      sessionId,
      session.patientId ? { patientId: session.patientId } : null,
      HFPromptBuilder.buildLeanVoice({ language: 'en', includeTools: false }),
      {
        asyncToolPersistence: true,
        detailedEscalationResults: heatherEscalationMode === 'assistant_tools',
        useDevPatientClock,
      }
    );
    // Live task checklist (FEATURE_CALL_TASK_CHECKLIST): flag-first, listen-only.
    attachCallTaskTracker(llmRouter, { sessionId, channel: 'voice' });
    // Live call hints (FEATURE_LIVE_CALL_HINTS): flag-first, listen-only.
    attachCallHintTracker(llmRouter, { sessionId, channel: 'voice', patientId: session.patientId });
    if (isIdentityGateEnabled() && !isIdentityGateEnabledForCall(identityGateDirection)) {
      llmRouter.markIdentityExempt('outbound_follow_up');
    }

    const state: LiveSessionState = {
      id: sessionId,
      callSid,
      streamSid,
      twilioWs,
      startedAt: new Date(),
      isActive: true,
      stopRequested: false,
      client: null,
      liveReady: false,
      closingLive: false,
      reconnectCount: 0,
      pendingBackendUpdate: Promise.resolve(),
      closedUsageSeconds: 0,
      pendingInboundAudio: [],
      ledger: new TranscriptLedger({ turnGapMs: LIVE_TURN_GAP_MS() }),
      llmRouter,
      escalationListener: new EscalationListenerAgent(sessionId, { patientId: session.patientId || undefined }),
      backgroundAgent: new BackgroundActionAgent(sessionId, { patientId: session.patientId || undefined }),
      direction,
      greetingMode,
      awaitingCallerFirstTurn,
      heatherEscalationMode,
      useDevPatientClock,
      patientId: session.patientId || undefined,
      voiceProtocol: 'hf',
      identityVerified: !isIdentityGateEnabledForCall(identityGateDirection),
      callVariant,
      nurseFallback: params.nurseFallback === 'true',
      audioSentMs: 0,
      audioPlaybackMs: 0,
      msSinceLastMark: 0,
      pendingMarks: new Map(),
      markCounter: 0,
      pendingConversationEnd: false,
    };
    this.sessions.set(sessionId, state);
    // FEATURE_VOICE_STREAM_RESUME bookkeeping: registered so the <Connect action>
    // route can tell a transfer from an ended call.
    voiceStreamRegistry.register(sessionId);

    state.keepAliveTimer = setInterval(() => {
      if (state.isActive && twilioWs.readyState === WebSocket.OPEN) {
        try {
          twilioWs.ping();
        } catch {
          /* next tick retries */
        }
      }
    }, TWILIO_PING_MS());

    state.edgeVad = new EdgeVad({
      sessionId,
      getAudioSentMs: () => state.audioSentMs,
      getAudioPlaybackMs: () => state.audioPlaybackMs,
      clearTwilioBuffer: () => this.clearTwilioBuffer(state),
    });

    this.wireLedger(state);
    this.wireRouter(state);

    void this.bootstrap(state, {
      callGuidance,
      callVariant,
      callerPhone,
      greetingAlreadySpoken: false,
      patientIdFromRow: session.patientId ?? null,
    });
    return state;
  }

  private async handleStreamStop(state: LiveSessionState, message: TwilioMediaStop) {
    logger.info('📞 Media stream stopped (live engine)', { sessionId: state.id, callSid: message.stop.callSid });
    state.stopRequested = true;
    state.endReason = inferVoiceCallEndReason({
      explicitReason: state.endReason,
      assistantCompleted: state.endReason === 'completed',
      hasPatientTurn: transcriptHasPatientTurn(state.llmRouter.getHistory()),
    });
    state.endDetail ??= 'twilio_media_stop';
    await this.cleanupSession(state);
  }

  // ---------------------------------------------------------------------------
  // Bootstrap: enrichment → prompts → session.start
  // ---------------------------------------------------------------------------

  private async bootstrap(
    state: LiveSessionState,
    input: {
      callGuidance: string;
      callVariant?: string;
      callerPhone?: string;
      greetingAlreadySpoken: boolean;
      patientIdFromRow: string | null;
    }
  ): Promise<void> {
    const enrichmentStartedAt = Date.now();
    const enrichmentPromise = buildSessionEnrichment(
      state.id,
      input.patientIdFromRow,
      input.callGuidance,
      input.greetingAlreadySpoken,
      state.awaitingCallerFirstTurn,
      input.callerPhone,
      state.direction,
      state.heatherEscalationMode,
      input.callVariant,
      state.useDevPatientClock
    );
    enrichmentPromise.catch((error) =>
      logger.error('Session enrichment failed (live engine)', error, { sessionId: state.id })
    );
    // The lane picks the voice prompt, which cannot change after session.start.
    // Read it off the patient row in parallel so a slow enrichment can never
    // start an ED call on the HF prompt (the Realtime bootstrap's P0-3 fix).
    const recordLanePromise = readRecordVoiceLane(input.patientIdFromRow, state.id);

    // The voice prompt is immutable, so it waits for what it needs (returning
    // opening, destination label, protocol, caregiver, screening name). The
    // patient's "hello" is buffered meanwhile and replayed on start.
    let enrichment: SessionEnrichmentData | undefined;
    try {
      enrichment = await Promise.race([
        enrichmentPromise,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ENRICHMENT_START_BUDGET_MS())),
      ]);
    } catch {
      enrichment = undefined;
    }
    logger.info('Live engine enrichment ready for session start', {
      sessionId: state.id,
      callflowEvent: 'live.enrichment.ready',
      ms: Date.now() - enrichmentStartedAt,
      onTime: !!enrichment,
    });
    if (!state.isActive) return;
    if (enrichment) {
      await this.applyEnrichment(state, enrichment);
    } else {
      // Slow path: start gated with PHI-free defaults; the backend is updated
      // when enrichment lands (the voice prompt cannot be, which is why the
      // budget exists). The lane is the one thing the voice prompt needs that
      // the patient row alone answers.
      const recordLane = await Promise.race([
        recordLanePromise,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), RECORD_LANE_GRACE_MS)),
      ]);
      if (recordLane) {
        const lane = resolveSessionVoiceLane(
          { protocol: state.voiceProtocol, source: state.voiceProtocolSource },
          { protocol: recordLane, source: 'record' }
        );
        state.voiceProtocol = lane.protocol;
        state.voiceProtocolSource = lane.source;
      }
      if (!state.isActive) return;
      void enrichmentPromise
        .then((late) => (state.isActive ? this.applyEnrichment(state, late) : undefined))
        .then(() => this.pushBackendConfig(state, 'late_session_enrichment'))
        .catch(() => undefined);
    }

    // Recording disclosure (listed organizations only): null for every other org. Never throws.
    const patientRow = state.patientId ? await patientRepository.findById(state.patientId).catch(() => null) : null;
    state.recordingDisclosure = await recordingDisclosureForCall({
      organizationId: patientRow?.organizationId ?? null,
      language: patientRow?.language ?? null,
      direction: state.direction,
    }).catch(() => null);
    if (state.recordingDisclosure) {
      attachRecordingDisclosureTracker(state.llmRouter, { sessionId: state.id, patientId: state.patientId });
    }

    // The opening is built by the same functions the stage prompts use, so the
    // voice model says what the lane's protocol says (the ED line names Heather
    // as an AI care companion calling for the care team).
    const edLane = state.voiceProtocol === 'ed_discharge';
    const inEd = edLane && (state.edTeachBackSession === true || input.callVariant === 'teach_back');
    const gateActive = !state.identityVerified && !inEd && state.clinicalStudioSession !== true;
    let openingLine: string | null = null;
    let openingGuidance: string | null = null;
    if (edLane && state.direction === 'outbound') {
      if (inEd) {
        openingGuidance = buildEdTeachBackSessionStagePrompt({
          phase: 'greeting',
          language: 'en',
          context: { patientFirstName: state.patientFirstName?.trim() || undefined },
        });
      } else if (gateActive) {
        openingLine = ED_IDENTITY_GATE_OPENING.en;
      } else {
        const since = await resolveSinceLastAtHomeCall(state.patientId).catch(() => null);
        openingLine = buildEdOpeningLine('en', {
          firstName: state.patientFirstName,
          returning: state.isReturningCheckIn === true,
          purpose: input.callVariant === WOUND_CARE_VARIANT ? 'neutral' : 'at_home',
          ...(since ? { sinceLastCall: since } : {}),
        });
      }
    }

    const voicePromptOptions: Parameters<typeof buildLiveVoicePrompt>[0] = {
      protocol: edLane ? 'ed_discharge' : 'hf',
      direction: state.direction,
      returning: state.isReturningCheckIn === true,
      callerFirst: state.awaitingCallerFirstTurn,
      destinationLabel: state.escalationDestinationLabel?.en ?? null,
      screeningLine:
        state.direction === 'outbound'
          ? buildScreeningAnnouncement('en', { patientFirstName: state.patientFirstName ?? null })
          : null,
      inboundVariant:
        state.direction === 'inbound' ? (state.patientId ? 'patient_callback' : 'unknown_caller') : undefined,
      caregiverPrimary: !!state.caregiverPrimary,
      clinicalStudio: state.clinicalStudioSession === true,
      openingLine,
      openingGuidance,
      identityGate: gateActive,
      inEd,
      recordingDisclosureLine: state.recordingDisclosure
        ? recordingDisclosureLine(state.recordingDisclosure.language)
        : null,
      nurseFallbackLine: state.nurseFallback ? NURSE_LINE_FALLBACK_OPENING : null,
      language: 'en',
    };
    state.voicePrompt = buildLiveVoicePrompt(voicePromptOptions);
    // A reconnect is a new session with the conversation seeded as history; it
    // must not greet or introduce Heather again.
    state.voicePromptResumed = buildLiveVoicePrompt({ ...voicePromptOptions, resumed: true });
    state.backendConfig = this.composeBackendConfig(state);

    this.createBridge(state);

    try {
      await this.connectLive(state, []);
    } catch (error) {
      logger.error('❌ Failed to start GPT-Live session', error, { sessionId: state.id });
      await streamingSessionRepository
        .update(state.id, {
          status: 'fallback_mode',
          errorCount: 1,
          endReason: 'provider_failure',
          endDetail: error instanceof Error ? error.message : 'GPT-Live bootstrap failed',
        })
        .catch(() => undefined);
      state.endReason = 'provider_failure';
      state.endDetail = error instanceof Error ? error.message : 'GPT-Live bootstrap failed';
      if (state.twilioWs.readyState === WebSocket.OPEN) state.twilioWs.close(1011, 'GPT-Live bootstrap failed');
      void this.cleanupSession(state);
      return;
    }

    void this.sendAppend(
      state,
      startContext({
        direction: state.direction,
        isReturningCheckIn: state.isReturningCheckIn,
        destinationLabel: state.escalationDestinationLabel?.en ?? null,
        caregiverLine: state.caregiverPrimary
          ? 'This call is to the patient’s primary caregiver, not the patient.'
          : null,
      }),
      'start_context'
    );

    // Inbound: the caller is waiting for Heather. The prompt tells her to
    // greet; this is the net if she waits for them instead.
    if (state.direction === 'inbound') {
      setTimeout(() => {
        if (state.isActive && !state.firstVoicedOutputAt) {
          void this.sendAppend(state, greetNowInbound(), 'inbound_greet_fallback');
        }
      }, INBOUND_GREET_FALLBACK_MS());
    }

    void this.ensureTranscript(state, state.patientId);
    this.startCallLengthCap(state);
    state.ledgerTimer = setInterval(() => state.ledger.tick(), 250);
  }

  /** Mirrors `applySessionEnrichment` on the Realtime engine, minus its prompt push. */
  private async applyEnrichment(state: LiveSessionState, enrichment: SessionEnrichmentData): Promise<void> {
    state.phaseConfig = enrichment.phaseConfig;
    // P0-3: the first RECORD-resolved lane wins; a defaulted 'hf' (enrichment
    // found no patient row) never overwrites it, because the voice prompt was
    // already built for that lane.
    const lane = resolveSessionVoiceLane(
      { protocol: state.voiceProtocol, source: state.voiceProtocolSource },
      { protocol: enrichment.voiceProtocol, source: enrichment.voiceProtocolSource }
    );
    if (lane.mismatch) {
      logger.error('Enrichment resolved a different voice lane than the session; keeping the first', undefined, {
        callflowEvent: 'voice.protocol.mismatch',
        sessionId: state.id,
        patientId: state.patientId ?? null,
        enrichmentPatientId: enrichment.patientId ?? null,
        keptProtocol: lane.protocol,
        enrichmentProtocol: enrichment.voiceProtocol ?? null,
      });
    }
    state.voiceProtocol = lane.protocol;
    state.voiceProtocolSource = lane.source;
    // The router decides ED-only tool paths from the lane, without a read.
    state.llmRouter.setVoiceLane(lane.protocol);
    state.edTeachBackSession = state.edTeachBackSession || enrichment.edTeachBackSession === true;
    // In the ED the 9-1-1-tier refusal says "tell your nurse", not "call 9-1-1".
    if (state.edTeachBackSession) state.llmRouter.markInEdSession();
    const edLane = state.voiceProtocol === 'ed_discharge';
    // The chest check runs exactly when this call's assess_ed_symptom carries the chest fields.
    state.llmRouter.setEdChestCheck(
      edLane && enrichment.phaseConfig.assessment.realtimeTools.some((tool) => toolRunsChestCheck(tool))
    );
    state.llmRouter.setContactPreferencesTextsOnly(
      edLane && enrichment.phaseConfig.assessment.realtimeTools.some((tool) => isTextsOnlyContactPreferencesTool(tool))
    );
    const teachBackV3Schema = teachBackV3SchemaOnCall(
      Object.values(enrichment.phaseConfig).map((phase) => phase?.realtimeTools)
    );
    if (teachBackV3Schema !== undefined) state.llmRouter.setTeachBackV3Schema(teachBackV3Schema);
    // ED_WHERE_TO_GO: the alert paths and the after-call number audit read these from the router.
    state.llmRouter.setEdWhereToGo(edLane ? enrichment.edWhereToGo : undefined);
    // PAPER_FACTS: lookup_medicine answers from the patient's own papers first, ED lane only.
    state.llmRouter.setEdMedicineLookup(edLane ? { paperFacts: enrichment.edPaperFacts ?? null } : undefined);
    if (enrichment.edTeachBackSession && !state.identityVerified) {
      state.identityVerified = true;
      logger.info('Identity gate skipped for the in-ED teach-back session', {
        callflowEvent: 'voice.identity.skipped',
        identity_mode: 'ra_present_in_ed',
        sessionId: state.id,
      });
    }
    if (enrichment.clinicalStudioSession && !state.identityVerified) {
      state.identityVerified = true;
      state.llmRouter.markIdentityExempt('clinical_studio_review');
      logger.info('Identity gate skipped for the Clinical Studio review call', {
        callflowEvent: 'voice.identity.skipped',
        identity_mode: 'clinical_studio_review',
        sessionId: state.id,
      });
    }
    state.clinicalStudioSession = enrichment.clinicalStudioSession === true;
    state.heatherEscalationMode = enrichment.heatherEscalationMode;

    if (enrichment.patientId) {
      state.patientId = enrichment.patientId;
      state.escalationListener.setPatientContext(enrichment.patientId);
      state.backgroundAgent.setPatientId(enrichment.patientId);
    }
    if (enrichment.patientContextForRouter) {
      state.llmRouter.setPatientContext(enrichment.patientContextForRouter, enrichment.patientContextForPrompt);
    }
    if (enrichment.callAgenda) state.llmRouter.initializeCallAgenda(enrichment.callAgenda);

    state.realtimeAutoCompactPatientSummary = enrichment.patientContextForPrompt
      ? HFPromptBuilder.buildCompactPatientSummary(enrichment.patientContextForPrompt, 'en', enrichment.hfPromptNow)
      : undefined;
    state.dischargeDate = enrichment.patientContextForPrompt?.dischargeDate ?? state.dischargeDate;
    state.realtimeAutoCallGuidance = enrichment.realtimeAutoCallGuidance;
    state.realtimeAutoSafeSessionInstructions = enrichment.realtimeAutoSafeSessionInstructions;
    state.caregiverPrimary = enrichment.caregiverPrimary;
    state.patientFirstName = enrichment.patientFirstName ?? state.patientFirstName;
    if (enrichment.isReturningCheckIn !== undefined) state.isReturningCheckIn = enrichment.isReturningCheckIn;
    if (enrichment.realtimeAutoSessionModules !== undefined) {
      state.realtimeAutoSessionModules = enrichment.realtimeAutoSessionModules;
    }
    if (enrichment.realtimeAutoPublicModules !== undefined) {
      state.realtimeAutoPublicModules = enrichment.realtimeAutoPublicModules;
    }
    if (enrichment.escalationDestinationLabel !== undefined) {
      state.escalationDestinationLabel = enrichment.escalationDestinationLabel;
    }

    if (enrichment.patientId) {
      await this.ensureTranscript(state, enrichment.patientId);
      if (enrichment.loadAssessmentWeightContext) {
        await ensureAssessmentWeightContext(state, state.llmRouter, 'en').catch((error) =>
          logger.error('Failed to cache assessment weight context (live engine)', error, { sessionId: state.id })
        );
      }
    }

    this.syncEscalationStateIntoRouter(state);
    this.startInCallText(state);
    this.startTriageDecision(state);
    this.startVoiceNoiseGuard(state);

    if (enrichment.deferredContextPromise) {
      void enrichment.deferredContextPromise
        .then(async (deferred) => {
          if (!deferred || !state.isActive || state.stopRequested) return;
          await this.applyEnrichment(state, deferred);
          this.pushBackendConfig(state, 'deferred_session_enrichment');
        })
        .catch((error) =>
          logger.error('Failed to apply deferred session enrichment (live engine)', error, { sessionId: state.id })
        );
    }
  }

  /**
   * Call length cap (VOICE_MAX_CALL_SECONDS, 40 minutes). One minute before
   * the cap Heather is told to say the fixed goodbye; the call ends 30 seconds
   * later, and a backstop ends it 10 seconds before the cap whatever happened.
   * The deploy drain window is sized from this cap, so every call must have one.
   */
  private startCallLengthCap(state: LiveSessionState): void {
    const capSeconds = getVoiceMaxCallSeconds();
    const { goodbyeAtMs, backstopAtMs } = computeCallCapSchedule(state.startedAt.getTime(), capSeconds);
    const now = Date.now();
    const live = () => state.isActive && !state.stopRequested && !state.pendingConversationEnd;
    state.callCapGoodbyeTimer = setTimeout(() => {
      if (!live()) return;
      logger.info('Call-length cap: Heather says goodbye (live engine)', {
        callflowEvent: 'voice.call_cap.goodbye',
        sessionId: state.id,
        capSeconds,
      });
      void this.sendAppend(state, callCapGoodbye(buildCallCapGoodbyeInstruction('en')), 'call_length_cap_goodbye');
      state.callCapEndTimer = setTimeout(() => {
        if (live()) this.scheduleConversationEnd(state, 'call_length_cap');
      }, 30_000);
      state.callCapEndTimer.unref?.();
    }, Math.max(0, goodbyeAtMs - now));
    state.callCapGoodbyeTimer.unref?.();
    state.callCapBackstopTimer = setTimeout(() => {
      if (!live()) return;
      logger.warn('Call-length cap reached before the goodbye finished; ending the call (live engine)', {
        callflowEvent: 'voice.end.call_cap_backstop',
        sessionId: state.id,
        capSeconds,
      });
      this.scheduleConversationEnd(state, 'call_length_cap_backstop');
    }, Math.max(0, backstopAtMs - now));
    state.callCapBackstopTimer.unref?.();
  }

  /** In-call texting: resolved once per call, after enrichment. Switch first; never throws. */
  private startInCallText(state: LiveSessionState): void {
    if (!isInCallTextEnabled()) return;
    if (state.inCallText || state.inCallTextChecked) return;
    if (!state.patientId || !state.callSid) return;
    state.inCallTextChecked = true;
    void startInCallTextForCall(
      {
        sessionId: state.id,
        patientId: state.patientId,
        callSid: state.callSid,
        caregiverPrimary: Boolean(state.caregiverPrimary),
        isIdentityVerified: () => state.identityVerified === true,
        allowedNumbers: () => {
          const inputs = state.llmRouter.getEdWhereToGo();
          if (!inputs || !isEdWhereToGoEnabled()) return [];
          return numbersEntriesFor(inputs, state.inCallText?.language ?? 'en', 'sms');
        },
      },
      createInCallTextPorts()
    )
      .then(({ session }) => {
        if (!session || !state.isActive || this.sessions.get(state.id) !== state) return;
        // A later enrichment may have found that a caregiver is the one on the line.
        if (state.caregiverPrimary) return;
        state.inCallText = session;
        state.llmRouter.setInCallText(session);
        this.pushBackendConfig(state, 'in_call_text');
      })
      .catch((error) => {
        logger.warn('In-call texting could not start (live engine)', {
          callflowEvent: 'in_call_text.start_failed',
          sessionId: state.id,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      });
  }

  /** Triage decision (TRIAGE_DECISION_MODE=live): once per call, after enrichment. Mode first; never throws. */
  /**
   * Voice noise guard, the parts that apply to this engine: the router refuses
   * a fragment as an answer and the prompt tells Heather to ask again. The
   * model owns interruption here, so the Realtime blip handling has no twin.
   */
  private startVoiceNoiseGuard(state: LiveSessionState): void {
    if (state.noiseGuard || !state.patientId) return;
    void isVoiceNoiseGuardForCall({ patientId: state.patientId })
      .then((on) => {
        if (!on || !state.isActive || this.sessions.get(state.id) !== state) return;
        state.noiseGuard = true;
        state.llmRouter.setNoiseGuard(true);
        logger.info('Voice noise guard is on for this call (live engine)', {
          callflowEvent: 'voice.noise_guard.on',
          sessionId: state.id,
          patientId: state.patientId,
        });
        this.pushBackendConfig(state, 'voice_noise_guard');
      })
      .catch(() => undefined);
  }

  private startTriageDecision(state: LiveSessionState): void {
    if (triageDecisionMode() !== 'live') return;
    if (state.triageDecisionLive || state.triageDecisionChecked) return;
    if (!state.patientId) return;
    state.triageDecisionChecked = true;
    const base = {
      patientId: state.patientId,
      edLane: state.voiceProtocol === 'ed_discharge',
      woundCare: state.callVariant === 'wound_care',
      symptomCheckActive: false,
    };
    if (state.edTeachBackSession === true) {
      void isTriageInEdRuleForCall({ ...base, inEdSession: true })
        .then((on) => {
          if (!on || !state.isActive || this.sessions.get(state.id) !== state) return;
          state.triageInEdRule = true;
          state.llmRouter.setTriageInEdRule(true);
          this.pushBackendConfig(state, 'triage_in_ed_rule');
        })
        .catch(() => undefined);
      return;
    }
    void isTriageDecisionLiveForCall({ ...base, inEdSession: false })
      .then((live) => {
        if (!live || !state.isActive || this.sessions.get(state.id) !== state) return;
        state.triageDecisionLive = true;
        state.llmRouter.setTriageDecisionLive(true);
        logger.info('Triage decision is live for this call (live engine)', {
          callflowEvent: 'triage_decision.live_for_call',
          sessionId: state.id,
          patientId: state.patientId,
        });
        this.pushBackendConfig(state, 'triage_decision_live');
      })
      .catch(() => undefined);
  }

  /** ED at-home runtime blocks; empty in the ED, on wound care, with the switch off, and before identity. */
  private edEmergencyLimitBlocks(state: LiveSessionState): string[] {
    if (!state.identityVerified) return [];
    if (state.edTeachBackSession || state.callVariant === 'wound_care' || !isEdEmergencyLimitsEnabled()) return [];
    let settled: EmergencyReply | null = null;
    try {
      settled = state.llmRouter.getEmergencyInstructionSettled?.() ?? null;
    } catch {
      settled = null;
    }
    return [ED_DESTINATION_FIDELITY_RULE, ...(settled ? [buildEmergencyInstructionSettledBlock(settled)] : [])];
  }

  /** Heather's own create_escalation succeeded on an at-home ED call: lock the disposition. */
  private maybeLockEdDisposition(state: LiveSessionState, rawArgs: unknown, result?: unknown): void {
    if (state.voiceProtocol !== 'ed_discharge' || state.edTeachBackSession) return;
    if (isEdWhereToGoEnabled()) {
      const guidance = (result as { followUpGuidance?: { continueNormalAgenda?: unknown } } | null | undefined)
        ?.followUpGuidance;
      if (!guidance || guidance.continueNormalAgenda !== false) return;
    }
    let level: unknown;
    try {
      const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
      level = (args as { level?: unknown } | null | undefined)?.level;
    } catch {
      return;
    }
    if (level !== 'urgent' && level !== 'emergency') return;
    if (state.edDispositionLockLevel === 'emergency' || state.edDispositionLockLevel === level) return;
    state.edDispositionLockLevel = level;
    logger.info('ED disposition lock engaged after an escalation (live engine)', {
      callflowEvent: 'voice.ed.disposition_lock',
      sessionId: state.id,
      patientId: state.patientId,
      level,
    });
  }

  private syncEscalationStateIntoRouter(state: LiveSessionState) {
    const listener = state.escalationListener.getState();
    state.llmRouter.syncEscalationState({
      detected: listener.detected,
      emergencyDetected: listener.level === 'emergency',
      followUpCount: listener.followUpCount,
      maxFollowUps: listener.maxFollowUps,
    });
  }

  // ---------------------------------------------------------------------------
  // The backend prompt: same composition as realtime.ts buildLiveSessionDirectives
  // ---------------------------------------------------------------------------

  private composeBackendConfig(state: LiveSessionState): LiveBackendConfig {
    const phase = state.phaseConfig?.greeting;
    const escalationDirective = state.escalationListener.getPromptDirective();
    const stageContext = state.llmRouter.getStageContext();
    const contextLead = buildAgendaCoverageLead(stageContext, {
      includeRemainingOrder: state.voiceProtocol !== 'ed_discharge' && state.direction !== 'inbound',
      exploreFirst: state.voiceProtocol === 'ed_discharge',
    });
    const currentContext = [
      contextLead,
      state.identityVerified && state.voiceProtocol !== 'ed_discharge'
        ? state.assessmentWeightPromptBlock?.trim()
        : undefined,
      state.toolFollowUpDirective?.trim(),
      state.escalationAcknowledged ? ESCALATION_ACKNOWLEDGED_DIRECTIVE : undefined,
    ]
      .filter(Boolean)
      .join('\n');

    // Identity gate switched off: the model is not offered verify_patient_identity at all.
    const phaseTools = phase?.realtimeTools ?? buildLiveGateFallbackTools(state.heatherEscalationMode);
    const gatedTools = isIdentityGateEnabled()
      ? phaseTools
      : phaseTools.filter((tool) => tool.name !== 'verify_patient_identity');
    // Triage decision live for this call: the baseline fields on assess_ed_symptom.
    const triageTools = state.triageDecisionLive ? withTriageDecisionTool(gatedTools) : gatedTools;
    // In-call texting: the tool rides every backend update once the call has a session.
    const realtimeTools = (
      state.inCallText
        ? applyInCallTextToDirectives(
            { instructions: '', tools: triageTools },
            { identityVerified: false, language: state.inCallText.language }
          ).tools
        : triageTools
    ) as typeof phaseTools;
    let edCompositePrompt: string | undefined;
    if (state.voiceProtocol === 'ed_discharge' && phase) {
      const edBase =
        !state.identityVerified && phase.identityGatePrompt ? phase.identityGatePrompt : phase.systemPrompt;
      const edExtras = [
        state.llmRouter.getSummary().totalTurns > 0 ? ED_CONVERSATION_STARTED_DIRECTIVE : undefined,
        state.realtimeAutoSafeSessionInstructions,
        currentContext,
        state.realtimeAutoPublicModules,
        state.identityVerified ? state.realtimeAutoSessionModules : undefined,
        // After Heather's own urgent/emergency escalation on an at-home call,
        // keep the rest of the call consistent with the advice.
        state.edDispositionLockLevel ? buildEdDispositionLockBlock({ level: state.edDispositionLockLevel }) : undefined,
        // ED at-home (ED_EMERGENCY_LIMITS): say the place the list names, and
        // stop repeating the 9-1-1 line once it is settled.
        ...this.edEmergencyLimitBlocks(state),
        // Triage decision live for this call: the tool decides (after identity only).
        state.triageDecisionLive && state.identityVerified ? TRIAGE_LIVE_PROMPT_BLOCK : undefined,
        // In-ED session of a triage-decision org: a symptom they came in with is not an emergency.
        state.triageInEdRule ? TRIAGE_IN_ED_PROMPT_BLOCK : undefined,
      ]
        .filter(Boolean)
        .join('\n\n');
      edCompositePrompt = edExtras ? `${edBase}\n\n${edExtras}` : edBase;
    }

    const config = buildLiveBackendConfig({
      state: state.identityVerified ? 'verified' : 'gate',
      language: 'en',
      realtimeTools,
      edCompositePrompt,
      escalationActive: !!escalationDirective || state.escalationCreated === true,
      prompt: {
        language: 'en',
        compactPatientSummary: state.realtimeAutoCompactPatientSummary,
        currentContext,
        callGuidance: state.realtimeAutoCallGuidance,
        sessionInstructions:
          [
            state.realtimeAutoPublicModules,
            state.identityVerified ? state.realtimeAutoSessionModules : undefined,
          ]
            .filter(Boolean)
            .join('\n\n') || undefined,
        safeSessionInstructions: state.realtimeAutoSafeSessionInstructions,
        caregiverPrimary: state.caregiverPrimary,
        waitForCallerFirst: state.awaitingCallerFirstTurn,
        conversationStarted: state.llmRouter.getSummary().totalTurns > 0,
        availableToolNames: realtimeTools
          .map((t) => t.name)
          .filter((n): n is ToolInstructionName => RENDERABLE_TOOL_NAMES.has(n as ToolInstructionName)),
        escalationMode: state.heatherEscalationMode,
      },
    });

    const override = LIVE_BACKEND_REASONING_OVERRIDE();
    // In-call texting: after identity, the block that tells Heather she can text this phone.
    const textingInstructions =
      state.inCallText && state.identityVerified
        ? applyInCallTextToDirectives(
            { instructions: config.instructions, tools: [] as Array<{ name: string }> },
            { identityVerified: true, language: state.inCallText.language }
          ).instructions
        : config.instructions;
    const disclosedInstructions = withRecordingDisclosurePrompt(textingInstructions, state.recordingDisclosure, 'session');
    const baseInstructions = state.noiseGuard
      ? `${disclosedInstructions}\n\n${NOISE_FRAGMENT_PROMPT_BLOCK}`
      : disclosedInstructions;
    return {
      ...config,
      instructions: escalationDirective ? `${baseInstructions}\n\n${escalationDirective}` : baseInstructions,
      reasoning: override ? { effort: override as any } : config.reasoning,
    };
  }

  /**
   * Re-send the backend config — the live counterpart of the Realtime engine's
   * `applyLiveSessionConfig`, called at the same triggers. Chained so updates
   * land in order; the bridge awaits the tail before resuming the backend.
   */
  private pushBackendConfig(state: LiveSessionState, trigger: string): void {
    if (!state.isActive) return;
    const config = this.composeBackendConfig(state);
    const signature = backendSignature(config);
    state.backendConfig = config;
    const client = state.client;
    // Not connected (starting or reconnecting): connectLive compares what it
    // actually sent against state.backendConfig once started and re-pushes.
    if (!client || !state.liveReady) return;
    if (signature === state.lastBackendSignature) return;
    state.lastBackendSignature = signature;
    state.pendingBackendUpdate = state.pendingBackendUpdate
      .catch(() => undefined)
      .then(() =>
        client.updateDelegation({
          instructions: config.instructions,
          tools: config.tools,
          reasoning: config.reasoning,
        })
      )
      .then(() => {
        logger.info('Applied live backend config', {
          callflowEvent: 'voice.session_config.applied',
          voiceEngine: 'live',
          sessionId: state.id,
          trigger,
          identityVerified: state.identityVerified,
          promptLength: config.instructions.length,
          toolCount: config.tools.length,
          toolNames: config.tools.map((t) => t.name),
          reasoningEffort: config.reasoning.effort,
        });
      })
      .catch((error) => {
        logger.error('Live backend config update failed', error, {
          callflowEvent: 'live.error',
          sessionId: state.id,
          trigger,
        });
      });
  }

  // ---------------------------------------------------------------------------
  // GPT-Live connection
  // ---------------------------------------------------------------------------

  private async connectLive(
    state: LiveSessionState,
    input: LiveInitialItem[],
    options: { resumed?: boolean } = {}
  ): Promise<void> {
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
    const config = state.backendConfig!;
    const client = new GptLiveClient({
      apiKey,
      sessionId: state.id,
      safetyIdentifier: createHash('sha256').update(state.patientId || state.id).digest('hex'),
    });
    state.client = client;
    state.closingLive = false;
    this.wireClient(state, client);

    const started = await client.start({
      model: LIVE_MODEL(),
      instructions: options.resumed ? state.voicePromptResumed! : state.voicePrompt!,
      audio: { format: { type: 'audio/pcmu', rate: 8000 }, output: { voice: LIVE_VOICE() } },
      delegation: {
        type: 'responses',
        responses: {
          model: LIVE_BACKEND_MODEL(),
          instructions: config.instructions,
          tools: config.tools,
          tool_choice: 'auto',
          parallel_tool_calls: true,
          max_output_tokens: LIVE_BACKEND_MAX_OUTPUT_TOKENS(),
          reasoning: config.reasoning as any,
        },
      },
      ...(input.length > 0 ? { input } : {}),
      store: false,
    });
    state.liveReady = true;
    state.lastBackendSignature = backendSignature(config);
    logger.info('✅ GPT-Live session started for call', {
      sessionId: state.id,
      callflowEvent: 'live.session.started',
      liveSessionId: started.session?.id,
      expiresAt: started.session?.expires_at,
      identityVerified: state.identityVerified,
      voicePromptChars: state.voicePrompt!.length,
      backendPromptChars: config.instructions.length,
      toolCount: config.tools.length,
      seededTurns: input.length,
    });
    this.flushInbound(state);
    // A push that landed during the handshake was built against a config the
    // API never received — send the current one now.
    if (state.backendConfig && backendSignature(state.backendConfig) !== state.lastBackendSignature) {
      this.pushBackendConfig(state, 'config_changed_during_start');
    }
  }

  private wireClient(state: LiveSessionState, client: GptLiveClient) {
    const current = () => state.client === client;
    client.on('audio', (b64: string) => {
      if (current()) this.forwardAudio(state, b64);
    });
    client.on('input_transcript', (e: { delta: string; startMs?: number; endMs?: number }) => {
      if (!current() || !e.delta) return;
      state.ledger.addFragment('user', e.delta, e.startMs ?? Date.now(), e.endMs ?? e.startMs ?? Date.now());
    });
    client.on('output_transcript', (e: { delta: string; startMs?: number; endMs?: number }) => {
      if (!current() || !e.delta) return;
      state.ledger.addFragment('assistant', e.delta, e.startMs ?? Date.now(), e.endMs ?? e.startMs ?? Date.now());
    });
    client.on('delegation_created', (e: { delegationId?: string; offsetMs?: number }) => {
      if (!current()) return;
      state.ledger.onDelegationCreated(e.offsetMs);
      state.bridge?.onDelegationCreated(e.delegationId, e.offsetMs);
      logger.info('Live delegation created', {
        callflowEvent: 'live.delegation.created',
        sessionId: state.id,
        delegationId: e.delegationId,
        offsetMs: e.offsetMs,
      });
    });
    client.on('function_call', (call: { delegationId?: string; callId: string; name: string; argumentsJson: string }) => {
      if (!current() || !state.bridge) return;
      void state.bridge.handleFunctionCall(call).catch((error) =>
        logger.error('Live tool call failed outside the bridge', error, { sessionId: state.id, name: call.name })
      );
    });
    client.on('backend_completed', (e: { delegationId?: string; usage?: unknown }) => {
      if (!current()) return;
      state.lastBackendCompletedAt = Date.now();
      state.bridge?.onBackendCompleted(e.delegationId, e.usage);
      // The backend model's tokens, kept past runtime_logs' retention
      // (llm_usage_events). Voice minutes are billed by duration (live.usage).
      recordLlmUsage({
        feature: 'voice_phone',
        model: LIVE_BACKEND_MODEL(),
        usage: usageFromResponses(e.usage),
        status: 'ok',
        sessionId: state.id,
        patientId: state.patientId,
        transcriptId: state.transcriptId,
      });
    });
    client.on('live_error', (err: any) => {
      if (!current()) return;
      void streamingSessionRepository
        .findById(state.id)
        .then((s) => (s ? streamingSessionRepository.update(state.id, { errorCount: (s.errorCount || 0) + 1 }) : undefined))
        .catch(() => undefined);
      logger.warn('GPT-Live error on call', { sessionId: state.id, code: err?.code, message: err?.message });
    });
    const onLost = (why: string) => {
      if (!current() || !state.isActive || state.closingLive || state.stopRequested) return;
      state.liveReady = false;
      if (state.usageCountedFor !== client) {
        state.closedUsageSeconds += client.getUsageSeconds();
        state.usageCountedFor = client;
      }
      void this.reconnectLive(state, why);
    };
    client.on('closed', (result: { reason?: string }) => onLost(`session_closed:${result.reason ?? 'unknown'}`));
    client.on('socket_closed', (e: { code?: number }) => onLost(`socket_closed:${e.code ?? 'unknown'}`));
  }

  /** Bounded, re-arming reconnect, seeded with the conversation so far. */
  private async reconnectLive(state: LiveSessionState, why: string) {
    if (state.reconnectCount >= MAX_RECONNECTS()) {
      logger.error('GPT-Live reconnect budget exhausted; ending call', { sessionId: state.id, why });
      state.endReason = 'provider_failure';
      state.endDetail = `GPT-Live reconnect budget exhausted (${state.reconnectCount})`;
      if (state.twilioWs.readyState === WebSocket.OPEN) state.twilioWs.close(1011, 'GPT-Live connection lost');
      void this.cleanupSession(state);
      return;
    }
    state.reconnectCount += 1;
    try {
      state.client?.destroy();
    } catch {
      /* already gone */
    }
    const seed = buildReconnectSeed(state.ledger.toMessages());
    logger.warn('Reconnecting GPT-Live', {
      callflowEvent: 'live.session.reconnected',
      sessionId: state.id,
      attempt: state.reconnectCount,
      why,
      seededTurns: seed.length,
    });
    try {
      state.backendConfig = this.composeBackendConfig(state);
      await this.connectLive(state, seed, { resumed: true });
      // The new session has none of the old one's appends; re-send the durable ones.
      if (state.identityVerified && !state.clinicalStudioSession) {
        void this.sendAppend(
          state,
          identityVerifiedFacts({ firstName: state.patientFirstName ?? null, daysSinceDischarge: daysSince(state.dischargeDate) }),
          'reconnect_identity_verified'
        );
      }
      if (state.escalationAcknowledged) {
        void this.sendAppend(state, escalationAlreadyAnnounced(), 'reconnect_escalation_acknowledged');
      }
    } catch (error) {
      logger.error('GPT-Live reconnect failed', error, { sessionId: state.id });
      state.endReason = 'provider_failure';
      state.endDetail = error instanceof Error ? error.message : 'GPT-Live reconnect failed';
      if (state.twilioWs.readyState === WebSocket.OPEN) state.twilioWs.close(1011, 'GPT-Live connection lost');
      void this.cleanupSession(state);
    }
  }

  private async sendAppend(state: LiveSessionState, append: LiveAppend, reason: string): Promise<void> {
    const client = state.client;
    if (!client || !state.liveReady) return;
    try {
      if (append.channel === 'thinking') await client.appendThinking(append.content);
      else await client.appendInstructions(append.content);
      logger.info('Live append sent', { sessionId: state.id, channel: append.channel, reason });
    } catch (error) {
      logger.warn('Live append failed', {
        callflowEvent: 'live.error',
        sessionId: state.id,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  private createBridge(state: LiveSessionState) {
    const server = this;
    state.bridge = new DelegationBridge({
      client: {
        submitFunctionResult: (callId, output) => state.client?.submitFunctionResult(callId, output),
        continueBackend: () => state.client?.continueBackend(),
      },
      llmRouter: {
        onFunctionCall: async (callId, name, args, context) => {
          // Same split as realtime.ts: in the default assistant_tools mode the
          // router owns create_escalation; the legacy triage mode hands it to
          // the listener agent.
          if (name === 'create_escalation' && state.heatherEscalationMode !== 'assistant_tools') {
            const result = await state.escalationListener.handleAssistantRequestedEscalation(args);
            server.syncEscalationStateIntoRouter(state);
            server.pushBackendConfig(state, 'assistant_tool_call');
            return result;
          }
          return state.llmRouter.onFunctionCall(callId, name, args, context);
        },
      },
      ledger: state.ledger,
      sessionId: state.id,
      get patientId() {
        return state.patientId;
      },
      get transcriptId() {
        return state.transcriptId;
      },
      get destinationLabel() {
        return state.escalationDestinationLabel?.en;
      },
      beforeContinue: () => state.pendingBackendUpdate,
      // On a live triage call the symptom tool runs the decision's model; wait for its whole budget.
      toolTimeoutMsFor: (name) =>
        name === 'assess_ed_symptom' && state.triageDecisionLive === true
          ? Math.max(getToolCallTimeoutMs(), triageLiveToolWaitMs())
          : undefined,
      // Never "the tool failed, so 911": the decision is still running, and
      // asking again joins it (episode-memory.ts reuseOrRunDecision).
      timeoutResultFor: (name) =>
        name === 'assess_ed_symptom' && state.triageDecisionLive === true
          ? {
              status: 'pending',
              tool: name,
              tier: 'UNCLEAR',
              instruction:
                `Still deciding. Say only: "I'm still checking on that, one moment." Do not mention 9-1-1, do not say where to go, and do not call create_escalation. Then call assess_ed_symptom again with the same words and answers.`,
            }
          : undefined,
      neverLogArguments: (name) => DISCHARGE_PHOTO_TOOL_NAMES.has(name) || name === SEND_TEXT_MESSAGE_TOOL_NAME,
    });
    state.bridge.on('tool_completed', (e: { name: string; result: any }) => {
      if (e.name === 'end_conversation' && e.result?.endScheduled === true) {
        state.endResultSubmittedAt = Date.now();
        this.scheduleConversationEnd(state, 'tool:end_conversation');
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Turns
  // ---------------------------------------------------------------------------

  private wireLedger(state: LiveSessionState) {
    state.ledger.on('turn_closed', (turn: LedgerTurn) => {
      void this.inCallContext(state.id, state, async () => {
        if (turn.dropped) {
          logger.info('Live turn dropped by filters', {
            callflowEvent: 'live.turn.closed',
            sessionId: state.id,
            speaker: turn.speaker,
            dropReason: turn.dropReason,
            text: turn.speaker === 'user' ? turn.text : undefined,
          });
          return;
        }
        logger.info('Live turn closed', {
          callflowEvent: 'live.turn.closed',
          sessionId: state.id,
          speaker: turn.speaker,
          chars: turn.text.length,
          startMs: turn.startMs,
          endMs: turn.endMs,
        });
        try {
          if (turn.speaker === 'user') this.onUserTurn(state, turn.text);
          else this.onAssistantTurn(state, turn.text);
        } catch (error) {
          logger.error('Failed to handle live turn', error, { sessionId: state.id, speaker: turn.speaker });
        }
      });
    });
  }

  private onUserTurn(state: LiveSessionState, transcript: string) {
    state.lastUserTurnAt = Date.now();
    if (state.awaitingCallerFirstTurn) state.awaitingCallerFirstTurn = false;
    logger.info('📝 User transcript', { callflowEvent: 'voice.user.transcript', sessionId: state.id, transcript });

    state.llmRouter.startUserTurn(transcript);

    // Same order as realtime.ts: goodbye → screening → the listener gate
    // (second reader + triage listener). A screener's words must not reach the
    // second reader or the listener as if the patient said them.
    if (state.llmRouter.shouldEndAfterPatientGoodbye()) {
      this.scheduleConversationEnd(state, 'patient_goodbye_after_farewell');
      return;
    }

    const history = state.llmRouter.getFormattedHistory();
    if (
      state.screeningEncounteredAt === undefined &&
      history.filter((t) => t.role === 'user').length <= SCREENING_DETECTION_MAX_USER_TURNS
    ) {
      const screening = detectCarrierScreeningPrompt(transcript);
      if (screening.detected) {
        state.screeningEncounteredAt = Date.now();
        logger.info('Carrier call screening prompt detected (live engine)', {
          callflowEvent: 'voice.screening.encountered',
          sessionId: state.id,
          pattern: screening.pattern,
          excerpt: screening.excerpt,
        });
        // No screeningAnnounce append: the voice prompt already carries the
        // screening line, and appends are obeyed permanently — "say only this"
        // would outlive the screener.
        return;
      }
    }

    void getSecondReaderRunner()
      .observePatientTurn({
        patientId: state.patientId,
        transcriptId: state.transcriptId,
        channel: 'voice',
        promptPhase: 'live',
        latestTurn: transcript,
        recentTurns: history
          .filter((t): t is { role: 'user' | 'assistant'; content: string } => t.role !== 'system')
          .slice(-5, -1),
        livePatientTurns: history.filter((t) => t.role === 'user').map((t) => t.content),
        hasActiveEscalation: state.escalationListener.getState().detected || state.escalationCreated === true,
      })
      .catch((error) => logger.error('Second reader patient turn failed', error, { sessionId: state.id }));

    if (state.heatherEscalationMode !== 'assistant_tools') {
      void state.escalationListener
        .evaluateUserTurn({
          transcript,
          conversationHistory: state.llmRouter.getFormattedHistory(),
          promptPhase: 'live' as any,
        })
        .then((evaluation) => {
          if (!evaluation.shouldEscalate) return;
          this.syncEscalationStateIntoRouter(state);
          this.pushBackendConfig(state, 'listener_escalation_detected');
        })
        .catch((error) => logger.error('Escalation listener failed (live engine)', error, { sessionId: state.id }));
    }
  }

  /**
   * Heather said goodbye and the line stayed quiet: end the call. Without this
   * a live call ends only on end_conversation or a hangup.
   */
  private armFarewellSilenceClose(state: LiveSessionState) {
    if (state.farewellSilenceTimer) clearTimeout(state.farewellSilenceTimer);
    state.farewellSilenceTimer = undefined;
    if (!state.isActive || state.stopRequested || state.pendingConversationEnd) return;
    if (!state.llmRouter.hasAssistantSpokenFarewellRecently()) return;
    const armedAt = Date.now();
    const evaluate = (rechecks: number) => {
      state.farewellSilenceTimer = undefined;
      if (!state.isActive || state.stopRequested || state.pendingConversationEnd) return;
      // The patient spoke after the goodbye: the turn path owns what happens next.
      if ((state.lastUserTurnAt ?? 0) >= armedAt) return;
      const stillTalking = Date.now() - (state.lastVoicedOutputAt ?? 0) < 1500;
      if (state.bridge?.hasPendingCalls() || stillTalking) {
        if (rechecks >= 5) return;
        state.farewellSilenceTimer = setTimeout(() => evaluate(rechecks + 1), 2000);
        return;
      }
      if (!state.llmRouter.canCloseOnFarewellSilence()) return;
      logger.info("Line quiet after Heather's goodbye; ending the call (live engine)", {
        callflowEvent: 'voice.end.farewell_silence',
        sessionId: state.id,
        silentMs: Date.now() - armedAt,
      });
      this.scheduleConversationEnd(state, 'farewell_silence');
    };
    state.farewellSilenceTimer = setTimeout(() => evaluate(0), 7000);
  }

  private onAssistantTurn(state: LiveSessionState, text: string) {
    state.llmRouter.onResponseComplete(text);
    this.armFarewellSilenceClose(state);
    void streamingSessionRepository
      .findById(state.id)
      .then((s) => (s ? streamingSessionRepository.update(state.id, { totalTurns: (s.totalTurns || 0) + 1 }) : undefined))
      .catch(() => undefined);
  }

  private wireRouter(state: LiveSessionState) {
    const { llmRouter } = state;

    // Legacy triage_tool mode only (as in realtime.ts): the listener writes the
    // row itself, so the 9-1-1 net must know an escalation already exists.
    state.escalationListener.on('state_changed', () => {
      if (state.heatherEscalationMode === 'assistant_tools') return;
      this.syncEscalationStateIntoRouter(state);
      this.pushBackendConfig(state, 'listener_state_changed');
    });
    state.escalationListener.on('escalation_activated', (data: any) => {
      if (state.heatherEscalationMode === 'assistant_tools') return;
      logger.warn('Escalation listener activated escalation (live engine)', {
        callflowEvent: 'voice.escalation.activated',
        sessionId: state.id,
        escalationId: data?.escalationId,
        promptType: data?.promptType,
        level: data?.level,
      });
      state.escalationCreated = true;
      if (data?.level === 'emergency') state.emergencyEscalationCreated = true;
    });

    llmRouter.on('identity_verified', (data: any) => {
      state.identityVerified = true;
      logger.info('Identity verified — unblocking PHI for session (live engine)', {
        sessionId: state.id,
        nameOnly: data?.nameOnly === true,
      });
      // Pushed now, awaited by the bridge before the backend resumes.
      this.pushBackendConfig(state, 'identity_verified');
      // The ledger's phantom guard is deliberately NOT given the name (same as
      // realtime.ts): a patient saying their own name must never be dropped.
      void this.sendAppend(
        state,
        identityVerifiedFacts({
          firstName: state.patientFirstName ?? null,
          daysSinceDischarge: daysSince(state.dischargeDate),
        }),
        'identity_verified'
      );
    });

    llmRouter.on('identity_failed', (data: any) => {
      state.toolFollowUpDirective =
        "You could not verify the caller's identity. Briefly tell them you're unable to confirm their identity for their security and they should call their clinic directly, then call end_conversation. Do not share any personal or health information.";
      logger.warn('Identity verification exhausted — forcing secure end (live engine)', {
        sessionId: state.id,
        attempts: data?.attempts,
      });
      this.pushBackendConfig(state, 'identity_failed');
      void this.sendAppend(state, identityFailedSecureClose(), 'identity_failed');
    });

    llmRouter.on('user_turn_started', () => {
      void this.writeTranscript(state);
    });

    llmRouter.on('response_complete', (data: any) => {
      void this.writeTranscript(state);
      if (state.heatherEscalationMode !== 'assistant_tools') {
        state.escalationListener.observeAssistantTurn(data.fullText);
      }

      void ensureEmergencyReferralEscalation(state, data.fullText, {
        includeConditional: process.env.VOICE_911_ESCALATION_INCLUDE_CONDITIONAL === 'true',
      });

      void getSecondReaderRunner()
        .observeAssistantTurn({
          patientId: state.patientId,
          transcriptId: state.transcriptId,
          channel: 'voice',
          text: data.fullText,
        })
        .catch((error) => logger.error('Second reader assistant turn failed', error, { sessionId: state.id }));

      if (state.escalationCreated && !state.escalationAcknowledged) {
        const spokeAlert =
          mentionsEscalationDestination(data.fullText || '', state.escalationDestinationLabel) &&
          /\b(alert|alerting|alerted|notif(?:y|ying|ied)|informing|flagging|let(?:ting)? (?:your|the) care team know)\b/i.test(
            data.fullText || ''
          );
        if (spokeAlert) {
          state.escalationAcknowledged = true;
          this.pushBackendConfig(state, 'escalation_acknowledged');
          void this.sendAppend(state, escalationAlreadyAnnounced(), 'escalation_acknowledged');
        }
      }

      if (state.toolFollowUpDirective) {
        state.toolFollowUpDirective = undefined;
        this.pushBackendConfig(state, 'tool_follow_up_spoken');
      }
    });

    llmRouter.on('function_call_complete', (data: any) => {
      const result = data.result && typeof data.result === 'object' ? data.result : {};
      if (data.functionName === 'create_escalation') {
        const status = String(result.status ?? '');
        // needs_symptom_check: the server guard asked for the check first; nothing was created.
        const succeeded =
          !('error' in result) && status !== 'needs_live_evidence' && status !== 'needs_symptom_check';
        if (succeeded) {
          state.escalationCreated = true;
          this.maybeLockEdDisposition(state, data.arguments, data.result);
          try {
            const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
            if (args?.level === 'emergency') state.emergencyEscalationCreated = true;
          } catch {
            /* the safe direction: the safety net may add a second emergency row */
          }
          this.pushBackendConfig(state, 'escalation_created');
        }
      }
      if (data.functionName === 'triage_escalation') {
        const status = String(result.status ?? '');
        if (['created', 'duplicate_existing', 'emergency_guidance_required'].includes(status)) {
          state.escalationCreated = true;
          if (status === 'emergency_guidance_required' || String(result.level ?? '') === 'emergency') {
            state.emergencyEscalationCreated = true;
          }
          this.pushBackendConfig(state, 'escalation_created');
        }
      }
    });

    // ED at-home: the patient settled the 9-1-1 line (already called, or declined twice).
    llmRouter.on('emergency_instruction_settled', () => {
      if (state.isActive) this.pushBackendConfig(state, 'emergency_instruction_settled');
    });

    llmRouter.on('conversation_ended', (data: any) => {
      logger.info('Conversation end requested by assistant (live engine)', {
        sessionId: state.id,
        reason: data.reason,
      });
      this.scheduleConversationEnd(state, `tool:${data.reason || 'natural_end'}`);
    });

    llmRouter.on('reroute_requested', async (data: any) => {
      logger.info('Handling reroute request from AI (live engine)', { sessionId: state.id, reason: data.reason });
      try {
        const targetKind = await executeVoiceCallTransfer({
          sessionId: state.id,
          patientId: state.patientId,
          transcriptId: state.transcriptId,
          target: data.target,
          reason: data.reason,
        });
        if (!targetKind) return;
        state.endReason = 'transferred';
        state.endDetail = targetKind;
        void this.cleanupSession(state);
      } catch (error) {
        logger.error('Failed to handle reroute request (live engine)', error, { sessionId: state.id });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Transcript row
  // ---------------------------------------------------------------------------

  private async ensureTranscript(state: LiveSessionState, patientId?: string | null): Promise<void> {
    if (state.transcriptCreationPromise) await state.transcriptCreationPromise;
    if (state.transcriptId) {
      if (patientId && state.transcriptPatientId !== patientId) {
        try {
          await transcriptRepository.setPatient(state.transcriptId, patientId);
          state.transcriptPatientId = patientId;
        } catch (error) {
          logger.error('Failed to attach patient to transcript (live engine)', error, { sessionId: state.id });
        }
      }
      return;
    }
    state.transcriptCreationPromise = (async () => {
      const transcript = await transcriptRepository.create({
        patientId: patientId ?? null,
        conversationId: uuidv4(),
        messages: [],
        channel: 'voice',
        startedAt: new Date(),
      });
      state.transcriptId = transcript.id;
      state.transcriptPatientId = patientId ?? undefined;
      state.llmRouter.setTranscriptId(transcript.id);
      state.escalationListener.setTranscriptId(transcript.id);
      await streamingSessionRepository.update(state.id, { transcriptId: transcript.id });
      logger.info('Created new transcript (live engine)', {
        sessionId: state.id,
        transcriptId: transcript.id,
        patientId: patientId ?? null,
      });
    })();
    try {
      await state.transcriptCreationPromise;
    } catch (error) {
      logger.error('Failed to create transcript (live engine)', error, { sessionId: state.id });
    } finally {
      state.transcriptCreationPromise = undefined;
    }
  }

  private async writeTranscript(state: LiveSessionState): Promise<void> {
    const transcriptId = state.transcriptId;
    if (!transcriptId) return;
    try {
      const messages = state.llmRouter
        .getHistory()
        .map((turn) => ({ role: turn.role, content: turn.content, timestamp: turn.timestamp }));
      await transcriptRepository.update(transcriptId, messages);
      if (state.patientId) setImmediate(() => emitTranscriptUpdated(transcriptId));
    } catch (error) {
      logger.error('Failed to update transcript (live engine)', error, { transcriptId });
    }
  }

  // ---------------------------------------------------------------------------
  // Audio out
  // ---------------------------------------------------------------------------

  private forwardAudio(state: LiveSessionState, b64: string) {
    if (!state.isActive || state.twilioWs.readyState !== WebSocket.OPEN) return;
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length === 0) return;
    const now = Date.now();
    if (mulawFrameRms(bytes) >= SPEECH_RMS) {
      state.lastVoicedOutputAt = now;
      state.firstVoicedOutputAt ??= now;
    }
    const durationMs = bytes.length / 8;
    try {
      state.twilioWs.send(JSON.stringify({ event: 'media', streamSid: state.streamSid, media: { payload: b64 } }));
      state.audioSentMs += durationMs;
      state.msSinceLastMark += durationMs;
      if (state.msSinceLastMark >= MARK_EVERY_MS) {
        state.markCounter += 1;
        const name = `live_${state.markCounter}`;
        state.pendingMarks.set(name, state.msSinceLastMark);
        state.msSinceLastMark = 0;
        state.twilioWs.send(JSON.stringify({ event: 'mark', streamSid: state.streamSid, mark: { name } }));
      }
    } catch (error) {
      logger.warn('Failed to forward live audio to Twilio', {
        sessionId: state.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private clearTwilioBuffer(state: LiveSessionState) {
    if (!state.isActive || state.twilioWs.readyState !== WebSocket.OPEN) return;
    try {
      state.twilioWs.send(JSON.stringify({ event: 'clear', streamSid: state.streamSid }));
      state.pendingMarks.clear();
      state.audioPlaybackMs = state.audioSentMs;
      state.msSinceLastMark = 0;
    } catch (error) {
      logger.error('Error sending clear to Twilio (live engine)', error, { sessionId: state.id });
    }
  }

  // ---------------------------------------------------------------------------
  // End of call
  // ---------------------------------------------------------------------------

  /**
   * Hang up once the goodbye has been SAID. Mark drain is no signal here —
   * silence frames stream continuously, so marks always drain — so the close
   * waits for no tool in flight, Heather quiet for END_QUIET_MS by RMS, and
   * Twilio's buffer caught up; the watchdog caps it.
   *
   * A tool-driven end is the case that differs from Realtime: the BACKEND calls
   * end_conversation, and the voice model says the goodbye only after the
   * result goes back and the backend answers (~2–3 s). So a tool end also waits
   * for that backend answer, and then for the goodbye it prompts to be spoken
   * (or 3 s of nothing, if Heather has nothing more to say).
   */
  private scheduleConversationEnd(state: LiveSessionState, trigger: string) {
    if (!state.isActive || state.stopRequested || state.pendingConversationEnd) return;
    state.pendingConversationEnd = true;
    state.endReason = 'completed';
    state.endDetail = trigger;
    state.endScheduledAt = Date.now();
    logger.info('Scheduling conversation end', { callflowEvent: 'voice.end.scheduled', sessionId: state.id, trigger });

    const finish = (why: string) => {
      if (!state.isActive || !state.pendingConversationEnd) return;
      state.pendingConversationEnd = false;
      if (state.endPollTimer) clearInterval(state.endPollTimer);
      if (state.endWatchdog) clearTimeout(state.endWatchdog);
      logger.info('Closing Twilio WS after farewell (live engine)', {
        callflowEvent: why === 'watchdog' ? 'voice.end.watchdog_fired' : 'voice.end.closing',
        sessionId: state.id,
        msFromEndScheduled: Date.now() - (state.endScheduledAt ?? Date.now()),
      });
      setTimeout(async () => {
        await streamingSessionRepository
          .update(state.id, {
            status: 'completed',
            endedAt: new Date(),
            endReason: 'completed',
            endDetail: 'assistant_end_conversation',
          })
          .catch((e) => logger.error('Failed to update session status before close', e, { sessionId: state.id }));
        if (state.twilioWs.readyState === WebSocket.OPEN) state.twilioWs.close(1000, 'completed');
      }, 400);
    };

    const toolEnd = trigger.startsWith('tool:');
    state.endPollTimer = setInterval(() => {
      const now = Date.now();
      const sinceScheduled = now - (state.endScheduledAt ?? now);
      const sinceVoice = now - (state.lastVoicedOutputAt ?? 0);
      const buffered = state.audioSentMs - state.audioPlaybackMs;
      let goodbyeDone = true;
      if (toolEnd) {
        const resultAt = state.endResultSubmittedAt;
        const answeredAt = state.lastBackendCompletedAt;
        const backendAnswered = !!resultAt && !!answeredAt && answeredAt > resultAt;
        const spokeAfterAnswer = backendAnswered && (state.lastVoicedOutputAt ?? 0) > answeredAt!;
        goodbyeDone =
          backendAnswered && (spokeAfterAnswer ? sinceVoice >= END_QUIET_MS() : now - answeredAt! >= 3000);
      }
      if (
        goodbyeDone &&
        sinceScheduled >= END_MIN_GRACE_MS() &&
        sinceVoice >= END_QUIET_MS() &&
        !state.bridge?.hasPendingCalls() &&
        buffered <= MARK_EVERY_MS + 250
      ) {
        finish('quiet');
      }
    }, 200);
    state.endWatchdog = setTimeout(() => finish('watchdog'), END_WATCHDOG_MS());
    // Same 15 s hard fallback the Realtime engine keeps for a stuck close.
    state.endHardFallback = setTimeout(() => {
      if (state.isActive && state.twilioWs.readyState === WebSocket.OPEN) {
        logger.warn('Live end hard fallback fired; closing Twilio WS', { sessionId: state.id });
        state.twilioWs.close(1000, 'completed');
      }
    }, 15_000);
  }

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------

  private async cleanupSession(state: LiveSessionState) {
    if (!state.isActive) return;
    endCallHintsForSession(state.id);
    try {
      logger.info('Voice noise summary for this call', {
        callflowEvent: NOISE_GUARD_SUMMARY_EVENT,
        sessionId: state.id,
        ...buildNoiseGuardCallSummary({
          noiseGuard: state.noiseGuard === true,
          startedAt: state.startedAt,
          endedAt: new Date(),
          interruptionCount: 0,
          stats: undefined,
          fragmentsRefused: state.llmRouter?.getFragmentsRefused?.() ?? 0,
        }),
      });
    } catch {
      // Measurement only.
    }
    voiceStreamRegistry.unregister(state.id);
    // Flush any open turn into the router FIRST, so the final goodbye and a
    // last patient line reach the transcript and the post-call jobs.
    try {
      state.ledger.onSessionEnd();
    } catch (error) {
      logger.warn('Ledger flush failed at cleanup', { sessionId: state.id, error: String(error) });
    }
    state.isActive = false;
    state.stopRequested = true;
    for (const t of [state.ledgerTimer, state.keepAliveTimer, state.endPollTimer]) if (t) clearInterval(t);
    for (const t of [state.endWatchdog, state.endHardFallback, state.callCapGoodbyeTimer, state.callCapEndTimer, state.callCapBackstopTimer, state.farewellSilenceTimer]) if (t) clearTimeout(t);
    state.edgeVad?.reset();

    const endReason = inferVoiceCallEndReason({
      explicitReason: state.endReason,
      assistantCompleted: state.endReason === 'completed',
      hasPatientTurn: transcriptHasPatientTurn(state.llmRouter.getHistory()),
    });
    state.endReason = endReason;
    await streamingSessionRepository
      .update(state.id, {
        status: streamingStatusForEndReason(endReason),
        endedAt: new Date(),
        endReason,
        endDetail: state.endDetail ?? null,
      })
      .catch((error) => logger.error('Failed to persist session end-state (live engine)', error, { sessionId: state.id }));

    state.backgroundAgent.onSessionEnd(state.llmRouter.getHistory());

    // Close promptly: GPT-Live bills per second while the session is open.
    let seconds = state.closedUsageSeconds;
    let closeReason: string | undefined;
    if (state.client) {
      state.closingLive = true;
      const alreadyCounted = state.usageCountedFor === state.client;
      try {
        const closed = await state.client.close();
        if (!alreadyCounted) seconds += closed.seconds ?? state.client.getUsageSeconds();
        closeReason = closed.reason;
      } catch {
        if (!alreadyCounted) seconds += state.client.getUsageSeconds();
      }
      state.client.destroy();
    }
    logger.info('GPT-Live usage for call', {
      callflowEvent: 'live.usage',
      sessionId: state.id,
      seconds,
      estimatedAudioUsd: Math.round(seconds * (0.05 / 60) * 10000) / 10000,
      reconnects: state.reconnectCount,
      closeReason,
      toolCalls: state.ledger.allToolCalls().length,
      edgeClears: state.edgeVad?.getClearCount() ?? 0,
    });

    await finalizeVoiceCallRecords({
      sessionId: state.id,
      transcriptId: state.transcriptId,
      patientId: state.patientId,
      startedAt: state.startedAt,
      voicePipeline: 'live',
      callVariant: state.callVariant ?? null,
      edWhereToGo: state.llmRouter.getEdWhereToGo() ?? null,
      history: state.llmRouter
        .getHistory()
        .map((turn) => ({ role: turn.role, content: turn.content, timestamp: turn.timestamp })),
      formattedHistory: state.llmRouter
        .getFormattedHistory()
        .map((t) => ({ role: t.role, content: t.content })),
    });

    this.sessions.delete(state.id);
    this.lastSessionEndedAtMs = Date.now();
    logger.info('Session cleaned up (live engine)', { sessionId: state.id, remainingSessions: this.sessions.size });
  }
}

/**
 * The voice lane straight from the patient row, for the slow-enrichment path.
 * Undefined when there is no row or the read fails; the caller keeps 'hf'.
 */
async function readRecordVoiceLane(patientId: string | null, sessionId: string): Promise<VoiceProtocol | undefined> {
  if (!patientId) return undefined;
  try {
    const row = await patientRepository.findById(patientId);
    return row ? resolveVoiceProtocol(row.conditionRoute) : undefined;
  } catch (error) {
    logger.warn('Could not read the voice lane from the patient row; defaulting to hf', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function backendSignature(config: LiveBackendConfig): string {
  return createHash('sha256')
    .update(config.instructions)
    .update('|')
    .update(JSON.stringify(config.tools))
    .update('|')
    .update(config.reasoning.effort)
    .digest('hex');
}

function daysSince(date: string | Date | null | undefined): number | null {
  if (!date) return null;
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) return null;
  const days = Math.floor((Date.now() - t) / 86_400_000);
  return days >= 0 ? days : null;
}

/**
 * Text history for a reconnect: the most recent turns under the API's limits
 * (≤128 messages, ≤8,192 rendered tokens; we stay under ~7,000 by chars/4).
 */
export function buildReconnectSeed(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
): LiveInitialItem[] {
  const out: LiveInitialItem[] = [];
  let tokens = 0;
  for (let i = messages.length - 1; i >= 0 && out.length < 120; i--) {
    const m = messages[i];
    const cost = Math.ceil(m.content.length / 4) + 4;
    if (tokens + cost > 7000) break;
    tokens += cost;
    out.unshift({
      type: 'message',
      role: m.role,
      content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }],
    });
  }
  return out;
}
