/**
 * Web Client Realtime WebSocket Server
 * Handles browser-based audio streaming and text chat
 */

import WebSocket, { WebSocketServer } from 'ws';
import { IncomingMessage } from 'http';
import { randomUUID } from 'crypto';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  getVoiceBargeInMinSpeechMs,
  getVoiceSilenceDurationMs,
  getVoiceVadThreshold,
} from '../../../../packages/common/src/voice-vad-config';
import { OpenAIRealtimeClient } from '../../../../packages/transport/src/realtime-client';
import { buildTranscriptionHint, type TranscriptionHint } from '../asr/transcription-hint';
import { isLikelyPhantomTranscript } from '../asr/phantom-transcript';
import { getRealtimeModelForSession, shouldUseRealtimeV2 } from '../lib/realtime-flags';
import {
  realtimeUsageStatus,
  recordLlmUsage,
  usageFromRealtime,
} from '../../../../packages/models/src/llm-usage';
import { resolveOpenAIRealtimeNoiseReduction } from '../lib/heather-production-config';
import { globalMetrics } from '../metrics/latency';
import {
  resolveRealtimeVoiceConfig,
  type OpenAIRealtimeAudioFormat,
  type OpenAIRealtimeVoice,
  type RealtimeVoiceProvider,
} from '../../../../packages/transport/src';
import { HFPromptBuilder, type PatientContext } from '../../../../packages/models/src/prompt-builder';
import { LLMStreamRouter } from '../llm/streamRouter';
import { attachCallTaskTracker } from '../lib/call-tasks/tracker';
import { attachCallHintTracker, endCallHintsForSession } from '../lib/call-hints/tracker';
import {
  attachCallThinkingTracker,
  endCallThinking,
  noteCallThinkingTranscript,
  recordCallThinkingPrompt,
} from '../lib/call-thinking/recorder';
import { endSymptomChecksForConversation } from '../lib/symptom-check/sweep';
import {
  checkSymptomRealtimeTools,
  observeForListener,
  policyOptionsFor,
  resolveVoiceSymptomCheck,
  startVoiceSymptomCheck,
  type VoiceCheckInputs,
  type VoiceSymptomCheck,
} from '../lib/symptom-check/voice';
import {
  applySymptomCheckListenerPrompt,
  applySymptomCheckPrompt,
  type PolicyOptions,
} from '../../../../packages/triage/src/symptom-check/prompt';
import {
  EscalationListenerAgent,
  type EscalationEvaluationResult,
} from '../llm/escalation-listener';
import { BackgroundActionAgent } from '../llm/background-action-agent';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { verifyToken } from '../../../../packages/common/src/auth';
import { checkScopedPatientAccess } from '../lib/patient-access';
import { generateCareManagementNote } from '../llm/care-documentation';
import {
  loadPatientContextFromDatabase,
  resolvePatientIdentifier,
} from '../lib/patient-context-loader';
import { CallProvenanceRecorder, isCallProvenanceEnabled } from '../lib/call-provenance';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import { generateAnchoredFollowups } from '../lib/chat-followups';
import {
  buildCallAgenda,
  buildVoicePhaseConfigSet,
  resolveVoiceProtocol,
  INITIAL_VOICE_PHASE,
  type VoiceConversationPhase,
  type VoicePhaseConfigSet,
} from '../lib/voice-phase-config';
import { applyEdCallAgenda } from '../lib/ed-call-agenda';
import { buildEdDischargeContextForPatient } from '../lib/ed-discharge-context';
import {
  computeChecklistStageAdvancement,
  isChecklistStageAdvancementTool,
} from '../lib/voice-phase-advancement';
import { shouldDeferChecklistAdvanceForWeightEscalation } from '../lib/voice-checklist-tools';
import {
  buildPhaseTransitionDirective,
  buildPostToolContinuationDirective,
  didAssistantAlreadyAdvanceToNextTopic,
} from '../lib/voice-phase-transition';
import { type CallAgenda, createDefaultCallAgenda } from '../lib/voice-stage-context';
import { shouldProactivelySpeakPhaseHandoff } from './phase-handoff';
import {
  getPublicChatPromptBaseLanguage,
  getPublicChatResponseLanguageDirective,
  normalizePublicChatLanguage,
  type PublicChatLanguage,
} from '../lib/chat-language';
import { getPublicChatKnowledgeInstruction } from '../lib/chat-knowledge';
import {
  getPlaygroundVoiceEscalationToolNames,
  getPlaygroundVoiceRealtimeTools,
  getPlaygroundVoiceSystemPrompt,
  isSimplePlaygroundRealtimeProfile,
  normalizePlaygroundVoiceAgentProfile,
  type PlaygroundVoiceAgentProfile,
} from '../lib/playground-voice-profile';
import { ensureAssessmentWeightContext } from '../lib/voice-weight-context';
import { ensureAssessmentMedicationContext } from '../lib/voice-medication-context';
import { teachBackV3SchemaOnCall } from '../lib/teach-back-v3/schema-on-call';
import type { WeightSnapshot } from '../../../../packages/triage/src/weight-log-evaluation';
import { getSecondReaderRunner } from '../../../../packages/triage/src/second-reader-runner';

const logger = createLogger('web-realtime-ws');

interface WebClientMessage {
  type: 'audio' | 'text' | 'interrupt' | 'playback_complete' | 'start';
  data?: string; // base64 audio or text content
  config?: any;
  responseId?: string;
}

interface PendingAssistantPlaybackCommit {
  text: string;
  responseId?: string;
}

interface WebSessionState {
  id: string;
  ws: WebSocket;
  /** Per-call provenance (0126): model, prompt hashes, release, switches. Record-only. */
  provenance?: CallProvenanceRecorder;
  openaiClient: OpenAIRealtimeClient;
  llmRouter: LLMStreamRouter;
  escalationListener: EscalationListenerAgent;
  backgroundAgent: BackgroundActionAgent;
  language: PublicChatLanguage;
  voiceProvider: RealtimeVoiceProvider;
  openaiVoice?: OpenAIRealtimeVoice;
  openaiOutputAudioFormat?: OpenAIRealtimeAudioFormat;
  currentResponseId?: string;
  pendingAssistantPlaybackCommit?: PendingAssistantPlaybackCommit;
  interruptedResponseId?: string;
  /**
   * Most recent completed ASR transcript of the patient's turn, passed to tool
   * calls as `reportedTranscript`. weight-log-evaluation cross-checks the tool's
   * numeric argument against the words actually spoken — a "271" heard as 71
   * is caught only when this is populated. The phone path gets this from
   * transcriptCorrelation (by responseId); the web path has no such correlation
   * map, so the latest transcript is the best available approximation.
   */
  lastUserTranscript?: string;
  bargeInActive: boolean;
  suppressedResponseIds: Set<string>;
  webBargeInTimer?: ReturnType<typeof setTimeout>;
  /**
   * Debounce timer armed on `speech_started` while Heather is responding. Only
   * when it fires (i.e. the caller has spoken continuously for
   * getVoiceBargeInMinSpeechMs) do we treat the input as a real barge-in and
   * cancel her. `speech_stopped` clears it, so a brief TTS echo or backchannel
   * no longer cuts her off mid-sentence (the web path previously cancelled on
   * the first VAD frame, with no debounce — unlike the phone path).
   */
  /** Set when a phase advances mid-turn; flushed after the handoff reply is sent. */
  pendingPhaseTransitionResponse?: boolean;
  phaseTransitionDirective?: string;
  toolFollowUpDirective?: string;
  phaseTransitionHandoffInFlight?: boolean;
  patientId?: string;
  isActive: boolean;
  mode: 'voice' | 'text';
  transcriptId?: string; // Database transcript ID
  transcriptCreationPromise?: Promise<void>;
  conversationId?: string; // For grouping conversations
  userId?: string; // optional authenticated user id from token
  visitorId?: string;
  termsAcceptedAt: Date;
  termsVersion: string;
  sessionContext?: string;
  sessionProtocol?: string;
  experience: 'default' | 'patient-chat';
  agentProfile: PlaygroundVoiceAgentProfile;
  autogreet: boolean;
  pendingTurnStartedAt?: number;
  patientContextForPrompt?: PatientContext;
  startedAt: Date;
  promptPhase: VoiceConversationPhase;
  phaseConfig?: VoicePhaseConfigSet;
  setupSummary: {
    mode: 'voice' | 'text';
    language: PublicChatLanguage;
    realtimeModel: string;
    voiceProvider: RealtimeVoiceProvider;
    openaiVoice?: OpenAIRealtimeVoice;
    outputAudioFormat?: OpenAIRealtimeAudioFormat;
    hasPatientId: boolean;
    hasSessionContext: boolean;
    hasSessionProtocol: boolean;
    bootstrapPromptLength: number;
    promptPhase: VoiceConversationPhase;
    agentProfile: PlaygroundVoiceAgentProfile;
  };
  cachedWeightSnapshot?: WeightSnapshot | null;
  assessmentWeightPromptBlock?: string;
  cachedAssessmentMedications?: string[];
  assessmentMedicationPromptBlock?: string;
  /** FEATURE_SYMPTOM_CHECK (dark): this session's symptom check; never set with the flag off. */
  symptomCheck?: VoiceSymptomCheck | null;
  symptomCheckStarting?: boolean;
  /** FEATURE_SYMPTOM_CHECK (dark): the policy and line fixes for this session's prompt; absent = today's prompt. */
  symptomCheckPrompt?: PolicyOptions | null;
}

interface WebSessionEnrichmentData {
  patientId?: string;
  patientContextForPrompt?: PatientContext;
  patientContextForRouter?: {
    patientId: string;
    language?: string;
    caseContext?: string;
    firstName?: string;
    lastName?: string;
  };
  phaseConfig: VoicePhaseConfigSet;
  callAgenda: CallAgenda;
  /** Language pin + vocabulary bias forwarded to input audio transcription. */
  transcriptionHint?: TranscriptionHint;
  /** FEATURE_SYMPTOM_CHECK (dark): absent with the flag off. */
  symptomCheck?: VoiceCheckInputs;
  /** R2 P1-5: the resolved protocol, so the router decides ED-only paths without a read. */
  voiceProtocol?: string;
}

type PhaseConfigMetrics = Record<
  VoiceConversationPhase,
  { promptLength: number; toolCount: number }
>;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_TERMS_VERSION = '2026-04-18';

const GET_PATIENT_CONTEXT_FIELD_NAMES = [
  'medications',
  'history',
  'memories',
  'discharge_instructions',
  'clinical_profile',
  'social_determinants',
  'full_profile',
] as const;

function parseOptionalDate(value: string | undefined): Date | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }

  return parsed;
}

function normalizeOptionalVisitorId(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  return value.trim().slice(0, 100);
}

export class WebRealtimeServer {
  private wss: WebSocketServer;
  private sessions: Map<string, WebSessionState> = new Map();
  // When true, the server is shutting down: reject new sessions but let
  // in-flight sessions finish (see drain()).
  private draining = false;

  constructor() {
    // Use noServer mode - we'll manually handle upgrade events
    this.wss = new WebSocketServer({
      noServer: true,
    });

    logger.info('🌐 Web Realtime WebSocket Server initialized', {
      path: '/ws/web-client',
    });

    this.setupHandlers();
  }

  // Handle WebSocket upgrade manually (called from server.ts upgrade event)
  handleUpgrade(request: IncomingMessage, socket: any, head: Buffer) {
    const origin = request.headers.origin;
    logger.info('Web Client WebSocket upgrade', {
      origin,
      url: request.url,
    });

    // Refuse new sessions while draining so a deploy/restart doesn't connect a
    // client to a process that is about to be killed.
    if (this.draining) {
      logger.warn('Rejecting new web client WebSocket during shutdown drain', {
        origin,
        url: request.url,
      });
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        ws.close(1013, 'Server shutting down');
      });
      return;
    }

    // Perform the upgrade
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit('connection', ws, request);
    });
  }

  private setupHandlers() {
    this.wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
      const rawUrl = req.url || '';
      logger.info('🔗 Web Client WebSocket CONNECTION EVENT FIRED', {
        rawUrl,
        headers: req.headers,
      });

      let url: URL;
      try {
        url = new URL(rawUrl || '', `http://${req.headers.host}`);
      } catch (parseError) {
        logger.error('Failed to parse WebSocket URL', parseError, { rawUrl });
        ws.close(1002, 'Invalid URL');
        return;
      }

      // We can generate a session ID or expect one from the client
      // For now, let's generate one if not provided
      const sessionId =
        url.searchParams.get('sessionId') ||
        `web_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      const patientId = url.searchParams.get('patientId') || undefined;
      const token = url.searchParams.get('token') || undefined;
      const language = normalizePublicChatLanguage(url.searchParams.get('language'));
      const patientContext = url.searchParams.get('patientContext') || undefined;
      const protocol = url.searchParams.get('protocol') || undefined;
      const conversationId = url.searchParams.get('conversationId') || undefined;
      const visitorId = normalizeOptionalVisitorId(url.searchParams.get('visitorId') || undefined);
      const termsAcceptedAt = parseOptionalDate(url.searchParams.get('termsAcceptedAt') || undefined);
      const termsVersion = url.searchParams.get('termsVersion') || undefined;
      const experience =
        url.searchParams.get('experience') === 'patient-chat' ? 'patient-chat' : 'default';
      const agentProfile = normalizePlaygroundVoiceAgentProfile(
        url.searchParams.get('agentProfile') || undefined
      );
      const autogreet = url.searchParams.get('autogreet') !== 'false';
      const realtimeV2Override = url.searchParams.get('realtimeV2') || url.searchParams.get('v2') || undefined;

      logger.info('📋 Web Client session details parsed', {
        sessionId,
        patientId,
        language,
        hasContext: !!patientContext,
        protocol,
        conversationId,
        visitorId,
        hasTermsAcceptedAt: !!termsAcceptedAt,
        termsVersion,
        experience,
        agentProfile,
        autogreet,
      });

      try {
        // Verify token if provided and pass userId into connection
        let userIdFromToken: string | undefined = undefined;
        if (token) {
          const payload = verifyToken(token);
          if (payload) userIdFromToken = payload.userId;
        }

        let resolvedTermsAcceptedAt: Date | undefined;
        let resolvedTermsVersion: string | undefined;
        const user = userIdFromToken ? await userRepository.findById(userIdFromToken) : null;
        if (user) {
          if (user.termsAccepted) {
            resolvedTermsAcceptedAt = user.termsAcceptedAt || new Date();
            resolvedTermsVersion = termsVersion || CHAT_TERMS_VERSION;
          }
        }

        if (!resolvedTermsAcceptedAt && termsAcceptedAt && termsVersion === CHAT_TERMS_VERSION) {
          resolvedTermsAcceptedAt = termsAcceptedAt;
          resolvedTermsVersion = termsVersion;
        }

        if (!resolvedTermsAcceptedAt || !resolvedTermsVersion) {
          throw new Error('Terms of Use must be accepted before starting chat.');
        }

        // Security review 2026-11-16: a patient's chart is attached only for a
        // signed-in care-team user who may see that patient (role + org
        // scope), the same rule as the HTTP chat. Anonymous sockets never get
        // one, and an alias (a demo name, a phone number) is resolved only
        // after the user is known.
        let authorizedPatientId: string | undefined;
        let candidate: string | undefined = patientId;
        if (candidate && user && !UUID_REGEX.test(candidate)) {
          const resolved = await resolvePatientIdentifier(candidate);
          // Nov 23, 2026 (code review): an alias with no patient behind it (a
          // demo name not seeded on this database) starts the session with no
          // chart, as before the security pass; refusing the socket broke the
          // Playground there. Anonymous sockets still never reach this.
          candidate = resolved.patientId;
        }
        if (candidate) {
          const access = await checkScopedPatientAccess({
            userId: user?.id,
            userRole: user ? user.role || 'case_manager' : undefined,
            patientId: candidate,
          });
          if (!access.allowed) {
            logger.warn('Refused a patient on browser voice', {
              callflowEvent: 'web_voice.patient_refused',
              sessionId,
              reason: access.reason,
            });
            throw new Error(access.publicMessage);
          }
          authorizedPatientId = access.patient.id;
        }

        await this.handleConnection(
          ws,
          sessionId,
          authorizedPatientId,
          language,
          userIdFromToken,
          visitorId,
          conversationId,
          resolvedTermsAcceptedAt,
          resolvedTermsVersion,
          patientContext,
          protocol,
          experience,
          agentProfile,
          autogreet,
          realtimeV2Override
        );
      } catch (error) {
        logger.error('Error handling web connection', error, {
          sessionId,
          errorMessage: (error as Error).message,
          errorStack: (error as Error).stack,
        });
        // Send error message to client before closing
        const errorMessage = (error as Error).message || 'Internal server error';
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              text: `Failed to initialize session: ${errorMessage}`,
            })
          );
        }
        ws.close(1011, errorMessage.substring(0, 123)); // WebSocket close reason limited to 123 bytes
      }
    });
  }

  private async handleConnection(
    ws: WebSocket,
    sessionId: string,
    patientId?: string,
    language: PublicChatLanguage = 'en',
    userId?: string,
    visitorId?: string,
    conversationId?: string,
    termsAcceptedAt?: Date,
    termsVersion?: string,
    sessionContext?: string,
    sessionProtocol?: string,
    experience: 'default' | 'patient-chat' = 'default',
    agentProfile: PlaygroundVoiceAgentProfile = 'heather',
    autogreet = true,
    realtimeV2Override?: string
  ) {
    // Create a session record in DB (optional, but good for consistency with voice calls)
    // Use a shortened callSid format to ensure it fits within database limit
    // Format: "web_" + first 24 chars of UUID (without dashes) = 28 chars total
    const shortSessionId = sessionId.replace(/-/g, '').substring(0, 24);
    const callSid = `web_${shortSessionId}`;

    await streamingSessionRepository.create({
      id: sessionId,
      callSid,
      status: 'connecting',
      direction: 'inbound',
      startedAt: new Date(),
      patientId:
        patientId &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(patientId)
          ? patientId
          : undefined,
    });

    // Initialize session state
    const sessionState = await this.initializeSession(
      ws,
      sessionId,
      patientId,
      language,
      userId,
      visitorId,
      conversationId,
      termsAcceptedAt,
      termsVersion,
      sessionContext,
      sessionProtocol,
      experience,
      agentProfile,
      autogreet,
      realtimeV2Override
    );

    ws.on('message', async (data: WebSocket.Data) => {
      try {
        const message = JSON.parse(data.toString()) as WebClientMessage;

        switch (message.type) {
          case 'audio':
            if (sessionState.isActive && message.data) {
              sessionState.mode = 'voice';
              // Forward audio to OpenAI
              sessionState.openaiClient.sendAudio(message.data);
            }
            break;

          case 'text':
            if (sessionState.isActive && message.data) {
              sessionState.mode = 'text';
              sessionState.pendingTurnStartedAt = Date.now();
              sessionState.llmRouter.startUserTurn(message.data);
              sessionState.openaiClient.sendUserTextMessage(message.data);
              if (isSimplePlaygroundRealtimeProfile(sessionState.agentProfile)) {
                sessionState.openaiClient.createResponse();
              } else {
                await this.runEscalationListenerGate(sessionState, message.data);
              }
            }
            break;

          case 'interrupt':
            if (sessionState.isActive) {
              this.triggerBrowserBargeIn(sessionState, 'client_interrupt');
            }
            break;

          case 'playback_complete':
            if (sessionState.isActive) {
              await this.finalizePendingAssistantPlaybackCommit(
                sessionState,
                message.responseId
              );
            }
            break;

          case 'start':
            if (sessionState.isActive) {
              sessionState.mode = 'voice';
              sessionState.pendingTurnStartedAt = Date.now();
              sessionState.openaiClient.createResponse();
            }
            break;

          default:
            logger.warn('Unknown message type', { type: message.type });
        }
      } catch (error) {
        logger.error('Error processing message', error);
      }
    });

    ws.on('close', () => {
      logger.info('Web Client WebSocket closed', { sessionId });
      this.cleanupSession(sessionState);
    });

    ws.on('error', (error) => {
      logger.error('Web Client WebSocket error', error, { sessionId });
      this.cleanupSession(sessionState);
    });
  }

  private async initializeSession(
    ws: WebSocket,
    sessionId: string,
    requestedPatientId?: string,
    language: PublicChatLanguage = 'en',
    userId?: string,
    visitorId?: string,
    conversationId?: string,
    termsAcceptedAt?: Date,
    termsVersion?: string,
    sessionContext?: string,
    sessionProtocol?: string,
    experience: 'default' | 'patient-chat' = 'default',
    agentProfile: PlaygroundVoiceAgentProfile = 'heather',
    autogreet = true,
    realtimeV2Override?: string
  ): Promise<WebSessionState> {
    let patientId = requestedPatientId;
    if (requestedPatientId && !UUID_REGEX.test(requestedPatientId)) {
      const resolved = await resolvePatientIdentifier(requestedPatientId);
      if (resolved.patientId) {
        patientId = resolved.patientId;
        logger.info('Resolved patient alias before web realtime session start', {
          sessionId,
          requestedPatientId,
          resolvedPatientId: resolved.patientId,
        });
      }
    }

    const isSimpleRealtimeProfile = isSimplePlaygroundRealtimeProfile(agentProfile);
    const effectiveRealtimeV2Override = isSimpleRealtimeProfile ? 'true' : realtimeV2Override;
    const bootstrapPrompt = this.buildBootstrapPrompt(
      language,
      sessionContext,
      sessionProtocol,
      agentProfile
    );
    const voiceConfig = resolveRealtimeVoiceConfig('web', language, {
      provider: isSimpleRealtimeProfile ? 'openai' : undefined,
    });
    const silenceDurationMs = getVoiceSilenceDurationMs();
    const vadThreshold = getVoiceVadThreshold();
    const realtimeTools = getPlaygroundVoiceRealtimeTools(agentProfile);

    const realtimeV2Enabled = shouldUseRealtimeV2({
      perSessionOverride: effectiveRealtimeV2Override,
      sessionId,
    });
    const realtimeModel = getRealtimeModelForSession({
      perSessionOverride: effectiveRealtimeV2Override,
      sessionId,
    });
    globalMetrics.tagSession(sessionId, {
      realtime_model: realtimeModel,
      realtime_v2: realtimeV2Enabled,
      voice_provider: voiceConfig.provider,
      transport: 'web',
    });

    // Pin transcription to the session language immediately (auto-detect drifts
    // into wrong languages on short/noisy utterances); enrichment refines the
    // hint with patient name + medications once the patient record is loaded.
    const initialTranscriptionHint = buildTranscriptionHint({ language });
    const openaiClient = new OpenAIRealtimeClient({
      apiKey: process.env.OPENAI_API_KEY!,
      model: realtimeModel,
      instructions: bootstrapPrompt,
      modalities: voiceConfig.openai.modalities,
      voice: voiceConfig.openai.voice,
      transcriptionLanguage: initialTranscriptionHint.language,
      transcriptionPrompt: initialTranscriptionHint.prompt,
      inputAudioFormat: 'pcm16',
      outputAudioFormat: voiceConfig.openai.outputAudioFormat,
      inputNoiseReduction: isSimpleRealtimeProfile
        ? resolveOpenAIRealtimeNoiseReduction()
        : 'off',
      turnDetection: {
        type: 'server_vad',
        threshold: vadThreshold,
        prefixPaddingMs: 300,
        silenceDurationMs,
        createResponse: isSimpleRealtimeProfile,
        interruptResponse: true,
      },
      tools: realtimeTools.length > 0 ? realtimeTools : undefined,
    });

    const initialPatientContext = patientId && UUID_REGEX.test(patientId)
      ? { patientId, language }
      : { language };
    const llmRouter = new LLMStreamRouter(sessionId, initialPatientContext, bootstrapPrompt, {
      asyncToolPersistence: true,
      detailedEscalationResults: agentProfile === 'simple_model_direct',
    });
    // Live task checklist (FEATURE_CALL_TASK_CHECKLIST): flag-first, listen-only.
    attachCallTaskTracker(llmRouter, { sessionId, channel: 'web' });
    // Live call hints (FEATURE_LIVE_CALL_HINTS): flag-first, listen-only, in memory.
    attachCallHintTracker(llmRouter, {
      sessionId,
      channel: 'web',
      patientId: patientId && UUID_REGEX.test(patientId) ? patientId : null,
    });
    // What steered Heather (FEATURE_CALL_THINKING): flag-first, listen-only; records the opening prompt.
    attachCallThinkingTracker(llmRouter, {
      sessionId,
      channel: 'web',
      patientId: patientId && UUID_REGEX.test(patientId) ? patientId : null,
      openingPrompt: bootstrapPrompt,
    });
    const escalationListener = new EscalationListenerAgent(sessionId, {
      patientId: patientId && UUID_REGEX.test(patientId) ? patientId : undefined,
    });
    const backgroundAgent = new BackgroundActionAgent(sessionId, {
      patientId: patientId && UUID_REGEX.test(patientId) ? patientId : undefined,
      // Skip the session-end fallback summary when Heather already sent one.
      careTeamSummarySentByTool: () => llmRouter.hasCareTeamSummaryBeenSent(),
    });
    const normalizedConversationId =
      conversationId && UUID_REGEX.test(conversationId) ? conversationId : randomUUID();

    const sessionState: WebSessionState = {
      id: sessionId,
      ws,
      openaiClient,
      llmRouter,
      escalationListener,
      backgroundAgent,
      language,
      voiceProvider: voiceConfig.provider,
      openaiVoice: voiceConfig.openai.voice,
      openaiOutputAudioFormat: voiceConfig.openai.outputAudioFormat,
      pendingAssistantPlaybackCommit: undefined,
      interruptedResponseId: undefined,
      bargeInActive: false,
      suppressedResponseIds: new Set<string>(),
      patientId: patientId && UUID_REGEX.test(patientId) ? patientId : undefined,
      isActive: true,
      mode: 'voice', // Default, can be inferred
      conversationId: normalizedConversationId,
      userId: userId,
      visitorId,
      termsAcceptedAt: termsAcceptedAt || new Date(),
      termsVersion: termsVersion || CHAT_TERMS_VERSION,
      sessionContext,
      sessionProtocol,
      experience,
      agentProfile,
      autogreet,
      startedAt: new Date(),
      promptPhase: INITIAL_VOICE_PHASE,
      setupSummary: {
        mode: 'voice',
        language,
        realtimeModel,
        voiceProvider: voiceConfig.provider,
        openaiVoice: voiceConfig.openai.voice,
        outputAudioFormat: voiceConfig.openai.outputAudioFormat,
        hasPatientId: !!(patientId && UUID_REGEX.test(patientId)),
        hasSessionContext: !!sessionContext?.trim(),
        hasSessionProtocol: !!sessionProtocol?.trim(),
        bootstrapPromptLength: bootstrapPrompt.length,
        promptPhase: INITIAL_VOICE_PHASE,
        agentProfile,
      },
    };

    const existingTranscript = await this.findExistingTranscript(sessionState);
    if (existingTranscript) {
      sessionState.transcriptId = existingTranscript.id;
      sessionState.llmRouter.setTranscriptId(existingTranscript.id);
      sessionState.escalationListener.setTranscriptId(existingTranscript.id);
    }

    this.sessions.set(sessionId, sessionState);

    this.setupOpenAIHandlers(sessionState);
    this.setupLLMHandlers(sessionState);
    this.setupEscalationListenerHandlers(sessionState);
    const enrichmentPromise = isSimpleRealtimeProfile
      ? undefined
      : this.buildSessionEnrichment(
          sessionId,
          patientId,
          language,
          experience,
          sessionContext,
          sessionProtocol
        );

    try {
      logger.info('Connecting to OpenAI Realtime API', {
        sessionId,
        promptStrategy: isSimpleRealtimeProfile ? 'simple-raw-realtime' : 'bootstrap-then-enrich',
        bootstrapPromptLength: bootstrapPrompt.length,
        silenceDurationMs,
        vadThreshold,
      });

      await openaiClient.connect();

      logger.info('Successfully connected to OpenAI Realtime API', { sessionId });
      logger.info('Playground realtime setup', {
        sessionId,
        setup: sessionState.setupSummary,
        experience,
        agentProfile,
        autogreet,
      });
      this.sendSessionInfo(sessionState);
      if (enrichmentPromise) {
        const enrichment = await enrichmentPromise;
        await this.applySessionEnrichment(sessionState, enrichment);
      }
      if (sessionState.autogreet) {
        openaiClient.createResponse();
      }

      await streamingSessionRepository.update(sessionId, {
        status: 'active',
      });
    } catch (error) {
      logger.error('Failed to connect to OpenAI', error, {
        sessionId,
        errorMessage: (error as Error).message,
        errorName: (error as Error).name,
      });
      const errorMsg = `Failed to connect to AI service: ${(error as Error).message}`;
      ws.close(1011, errorMsg.substring(0, 123));
      throw error;
    }

    return sessionState;
  }

  private buildBootstrapPrompt(
    language: PublicChatLanguage,
    sessionContext?: string,
    sessionProtocol?: string,
    agentProfile: PlaygroundVoiceAgentProfile = 'heather'
  ): string {
    const simplePrompt = getPlaygroundVoiceSystemPrompt(agentProfile);
    if (simplePrompt) {
      return simplePrompt;
    }

    const promptBaseLanguage = getPublicChatPromptBaseLanguage(language);
    const leanPrompt = HFPromptBuilder.buildLeanVoice({
      language: promptBaseLanguage,
      includeTools: false,
    });

    const sessionDirectives: string[] = [
      leanPrompt,
      'Start with a brief greeting and one short opening question so audio begins immediately.',
    ];
    const languageDirective = getPublicChatResponseLanguageDirective(language);
    if (languageDirective) {
      sessionDirectives.push(languageDirective);
    }

    const trimmedContext = sessionContext?.trim();
    if (trimmedContext) {
      sessionDirectives.push(`Additional session context: ${trimmedContext}`);
    }

    const trimmedProtocol = sessionProtocol?.trim();
    if (trimmedProtocol) {
      sessionDirectives.push(`Protocol for this session: ${trimmedProtocol}`);
    }

    return sessionDirectives.join('\n\n');
  }

  private async buildSessionEnrichment(
    sessionId: string,
    patientId: string | undefined,
    language: PublicChatLanguage,
    experience: 'default' | 'patient-chat',
    sessionContext?: string,
    sessionProtocol?: string
  ): Promise<WebSessionEnrichmentData> {
    logger.info('Building deferred web session enrichment', {
      sessionId,
      patientId,
      sessionLanguage: language,
    });

    let resolvedPatientId = patientId;
    let patientDetails: any = null;

    if (patientId) {
      const resolved = await resolvePatientIdentifier(patientId);
      patientDetails = resolved.patient;
      if (resolved.patientId) {
        resolvedPatientId = resolved.patientId;
        if (!UUID_REGEX.test(patientId)) {
          logger.info('Patient alias resolved for web session enrichment', {
            sessionId,
            requestedId: patientId,
            resolvedPatientId: resolved.patientId,
            found: !!patientDetails,
          });
        }
      }

      if (patientDetails?.id && patientDetails.id !== patientId) {
        resolvedPatientId = patientDetails.id;
        try {
          await streamingSessionRepository.update(sessionId, {
            patientId: patientDetails.id,
          });
        } catch (error) {
          logger.warn('Failed to attach resolved patient to web session', {
            sessionId,
            patientId: patientDetails.id,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
    }

    let diseasePhase: string | undefined;

    let fullPatientContext: PatientContext | undefined;
    let patientContextForRouter: WebSessionEnrichmentData['patientContextForRouter'];
    if (patientDetails) {
      patientContextForRouter = {
        patientId: patientDetails.id,
        language: language || patientDetails.language,
        caseContext: patientDetails.caseContext,
        firstName: patientDetails.firstName,
        lastName: patientDetails.lastName,
      };

      const loadedContext = await loadPatientContextFromDatabase(patientDetails.id, {
        includeMemories: true,
        includeRawCaseContextDocument: true,
      });

      if (loadedContext) {
        const baseHistory = loadedContext.history || 'No detailed history provided';
        const fullHistory = sessionContext
          ? `${baseHistory}\n\nAdditional session context: ${sessionContext}`
          : baseHistory;

        fullPatientContext = {
          ...loadedContext,
          history: fullHistory,
        };

        if (patientDetails.caseContext) {
          try {
            const caseContext = JSON.parse(patientDetails.caseContext);
            diseasePhase = caseContext.diseasePhase || patientDetails.diseasePhase;
          } catch {
            // ignore
          }
        }

        if (!diseasePhase) diseasePhase = patientDetails.diseasePhase ?? undefined;

        logger.info('Built comprehensive patient context for web realtime', {
          sessionId,
          patientId: patientDetails.id,
          medicationCount: fullPatientContext.medications?.length || 0,
          diseasePhase,
          hasSessionContext: !!sessionContext,
          hasHfProfile: !!loadedContext.hfClinicalSummary,
          memoryContextLoaded: Boolean(loadedContext.patientMemoryContext),
        });
      }
    }

    const sessionInstructionParts: string[] = [];
    if (!patientDetails && sessionContext?.trim()) {
      sessionInstructionParts.push(`Additional session context: ${sessionContext.trim()}`);
    }
    if (sessionProtocol?.trim()) {
      sessionInstructionParts.push(`Protocol for this session: ${sessionProtocol.trim()}`);
    }
    if (experience === 'patient-chat') {
      sessionInstructionParts.push(getPublicChatKnowledgeInstruction(language));
    }
    const languageDirective = getPublicChatResponseLanguageDirective(language);
    if (languageDirective) {
      sessionInstructionParts.push(languageDirective);
    }

    // Gated protocol selection (see resolveVoiceProtocol). Resolves to 'hf' for
    // every patient until ED_DISCHARGE_PROTOCOL_ENABLED is turned on, so the web
    // path is unchanged by default.
    const voiceProtocol = resolveVoiceProtocol(patientDetails?.conditionRoute);
    // Real discharge facts (was a first-name-only stub): the same builder the
    // phone path uses, so web and phone speak from identical documentation.
    const edDischarge =
      voiceProtocol === 'ed_discharge' && patientDetails?.id
        ? await buildEdDischargeContextForPatient(patientDetails.id)
        : undefined;

    // ED calls have no weight or fluid and salt topic (ed-call-agenda.ts).
    const callAgenda = applyEdCallAgenda(
      await buildCallAgenda(
        patientDetails?.id ||
          (resolvedPatientId && UUID_REGEX.test(resolvedPatientId) ? resolvedPatientId : undefined),
        getPublicChatPromptBaseLanguage(language)
      ),
      voiceProtocol === 'ed_discharge' && Boolean(edDischarge?.context)
    );

    // FEATURE_SYMPTOM_CHECK (dark): undefined with the flag off (no I/O), so the tools are today's.
    const symptomCheckPlan = await resolveVoiceSymptomCheck({
      patient: patientDetails,
      voiceProtocol,
      callVariant: null,
      surface: 'web',
      edConditionIds: edDischarge?.edKnowledge?.conditionIds,
      warningSigns: edDischarge?.context?.warningSymptoms,
      whereToGo: edDischarge?.whereToGo,
      language,
    });
    const phaseConfig = buildVoicePhaseConfigSet({
      language: getPublicChatPromptBaseLanguage(language),
      diseasePhase,
      patientContext: fullPatientContext,
      sessionInstructions: sessionInstructionParts.join('\n\n'),
      escalationMode: 'listener_agent',
      callAgenda,
      protocol: voiceProtocol,
      edDischargeContext: edDischarge?.context,
      edDiagnosis: edDischarge?.diagnosis,
      edGenericModule: edDischarge?.genericModule,
      edKnowledge: edDischarge?.edKnowledge,
      edWhereToGo: edDischarge?.whereToGo,
      edTeachBackV3: edDischarge?.teachBackV3,
      edTransitionsLane: edDischarge?.onTransitionsLane,
      purpose: edDischarge?.touchpointPurpose,
      patientAgeYears: edDischarge?.patientAgeYears,
      teachBackHistory: edDischarge?.teachBackHistory,
      woundCare: edDischarge?.woundCare,
      ...(symptomCheckPlan ? { symptomCheckTools: checkSymptomRealtimeTools(symptomCheckPlan, { includeAssess: true }) } : {}),
    });
    const initialPhase = INITIAL_VOICE_PHASE;

    logger.info('Built deferred web session enrichment', {
      sessionId,
      patientId:
        patientDetails?.id ||
        (resolvedPatientId && UUID_REGEX.test(resolvedPatientId) ? resolvedPatientId : undefined),
      phaseMetrics: this.getPhaseConfigMetrics(phaseConfig),
      initialPhase,
      hasPatientContext: !!fullPatientContext,
      hasSessionProtocol: !!sessionProtocol?.trim(),
    });

    return {
      patientId: patientDetails?.id || resolvedPatientId || undefined,
      patientContextForPrompt: fullPatientContext,
      patientContextForRouter,
      phaseConfig,
      callAgenda,
      voiceProtocol,
      transcriptionHint: buildTranscriptionHint({
        language: language || patientDetails?.language,
        firstName: patientDetails?.firstName,
        lastName: patientDetails?.lastName,
        medications: fullPatientContext?.medications,
      }),
      // FEATURE_SYMPTOM_CHECK (dark): no key with the flag off.
      ...(symptomCheckPlan
        ? {
            symptomCheck: {
              ...symptomCheckPlan.inputs,
              checkTools: ['check_symptom', 'assess_ed_symptom'].filter((name) =>
                [...phaseConfig.greeting.realtimeTools, ...phaseConfig.assessment.realtimeTools].some((t) => t.name === name)
              ),
            },
          }
        : {}),
    };
  }

  private async applySessionEnrichment(
    sessionState: WebSessionState,
    enrichment: WebSessionEnrichmentData
  ): Promise<void> {
    if (!sessionState.isActive) {
      return;
    }

    const { llmRouter, escalationListener, id: sessionId } = sessionState;
    sessionState.phaseConfig = enrichment.phaseConfig;
    sessionState.promptPhase = INITIAL_VOICE_PHASE;
    sessionState.setupSummary.promptPhase = INITIAL_VOICE_PHASE;
    sessionState.patientContextForPrompt = enrichment.patientContextForPrompt;

    if (enrichment.patientId) {
      sessionState.patientId = enrichment.patientId;
      escalationListener.setPatientContext(enrichment.patientId);
      sessionState.backgroundAgent.setPatientId(enrichment.patientId);
    }

    if (enrichment.patientContextForRouter) {
      llmRouter.setPatientContext(
        enrichment.patientContextForRouter,
        enrichment.patientContextForPrompt
      );
    }

    llmRouter.initializeCallAgenda(enrichment.callAgenda);
    // R2 P1-5: the router decides ED-only tool paths from the protocol, without a read.
    if (enrichment.voiceProtocol) llmRouter.setVoiceLane(enrichment.voiceProtocol);
    // R2 P2-27: teach-back results follow the log_teach_back_result schema this
    // session registered (pure; HF sessions carry none, so nothing is set).
    const teachBackV3Schema = teachBackV3SchemaOnCall(
      Object.values(enrichment.phaseConfig).map((phase) => phase?.realtimeTools)
    );
    if (teachBackV3Schema !== undefined) llmRouter.setTeachBackV3Schema(teachBackV3Schema);

    // FEATURE_SYMPTOM_CHECK (dark): enrichment carries inputs only with the flag on.
    if (enrichment.symptomCheck) {
      sessionState.symptomCheckPrompt = policyOptionsFor(enrichment.symptomCheck);
      const promptLane = enrichment.symptomCheck.lane;
      escalationListener.setPromptRewrite((prompt) => applySymptomCheckListenerPrompt(prompt, promptLane));
    }
    if (enrichment.symptomCheck && !sessionState.symptomCheck && !sessionState.symptomCheckStarting) {
      this.startSymptomCheck(sessionState, enrichment.symptomCheck);
    }

    if (enrichment.patientId) {
      await this.ensureTranscript(sessionState);
    }

    if (enrichment.transcriptionHint) {
      sessionState.openaiClient.updateSession({
        transcriptionLanguage: enrichment.transcriptionHint.language,
        transcriptionPrompt: enrichment.transcriptionHint.prompt,
      });
    }

    this.syncEscalationStateIntoRouter(sessionState, 'session_enrichment');
    this.applyLiveSessionConfig(sessionState, 'session_enrichment');

    logger.info('Applied deferred web session enrichment', {
      sessionId,
      phase: sessionState.promptPhase,
      phaseMetrics: this.getPhaseConfigMetrics(enrichment.phaseConfig),
      activePromptLength: enrichment.phaseConfig[INITIAL_VOICE_PHASE].systemPrompt.length,
      activeToolCount: enrichment.phaseConfig[INITIAL_VOICE_PHASE].realtimeTools.length,
      patientId: enrichment.patientId,
      hadPatientContext: !!enrichment.patientContextForPrompt,
    });
    logger.info('Playground realtime setup enrichment', {
      sessionId,
      setup: sessionState.setupSummary,
      phaseMetrics: this.getPhaseConfigMetrics(enrichment.phaseConfig),
      activePromptLength: enrichment.phaseConfig[INITIAL_VOICE_PHASE].systemPrompt.length,
      activeToolCount: enrichment.phaseConfig[INITIAL_VOICE_PHASE].realtimeTools.length,
      patientId: enrichment.patientId,
      hadPatientContext: !!enrichment.patientContextForPrompt,
    });
  }

  private syncEscalationStateIntoRouter(sessionState: WebSessionState, trigger: string) {
    const state = sessionState.escalationListener.getState();
    sessionState.llmRouter.syncEscalationState({
      detected: state.detected,
      followUpCount: state.followUpCount,
      maxFollowUps: state.maxFollowUps,
    });

    logger.info('Synced web escalation state into router', {
      sessionId: sessionState.id,
      trigger,
      detected: state.detected,
      followUpCount: state.followUpCount,
      maxFollowUps: state.maxFollowUps,
      escalationId: state.escalationId,
    });
  }

  private applyLiveSessionConfig(sessionState: WebSessionState, trigger: string) {
    if (!sessionState.phaseConfig || !sessionState.isActive) {
      return;
    }

    const activeConfig = sessionState.phaseConfig[sessionState.promptPhase];
    const escalationDirective = sessionState.escalationListener.getPromptDirective();
    const weightBlock =
      sessionState.promptPhase === 'assessment' && sessionState.assessmentWeightPromptBlock
        ? `\n\n${sessionState.assessmentWeightPromptBlock}`
        : '';
    const medicationBlock =
      sessionState.promptPhase === 'assessment' && sessionState.assessmentMedicationPromptBlock
        ? `\n\n${sessionState.assessmentMedicationPromptBlock}`
        : '';
    const phaseTransitionBlock = sessionState.phaseTransitionDirective
      ? `\n\n${sessionState.phaseTransitionDirective}`
      : '';
    const toolFollowUpBlock = sessionState.toolFollowUpDirective
      ? `\n\n${sessionState.toolFollowUpDirective}`
      : '';
    const assessmentContextBlocks = `${weightBlock}${medicationBlock}`;
    const composed = escalationDirective
      ? `${activeConfig.systemPrompt}${assessmentContextBlocks}${phaseTransitionBlock}${toolFollowUpBlock}\n\n${escalationDirective}`
      : `${activeConfig.systemPrompt}${assessmentContextBlocks}${phaseTransitionBlock}${toolFollowUpBlock}`;
    // FEATURE_SYMPTOM_CHECK (dark): the policy block and the line fixes; absent = today's instructions.
    const instructions = sessionState.symptomCheckPrompt
      ? applySymptomCheckPrompt(composed, sessionState.symptomCheckPrompt)
      : composed;

    const reasoningEffort = escalationDirective ? 'high' : activeConfig.reasoningEffort;

    sessionState.openaiClient.updateSession({
      instructions,
      tools: activeConfig.realtimeTools,
      reasoningEffort,
      voiceStyle: activeConfig.voiceStyle,
    });
    // What steered Heather (FEATURE_CALL_THINKING): record-only, never affects the call.
    noteCallThinkingTranscript(sessionState.id, sessionState.transcriptId);
    recordCallThinkingPrompt(
      sessionState.id,
      trigger,
      instructions,
      activeConfig.realtimeTools.map((tool: { name: string }) => tool.name)
    );

    logger.info('Applied live web realtime session config', {
      sessionId: sessionState.id,
      trigger,
      phase: sessionState.promptPhase,
      promptLength: instructions.length,
      toolCount: activeConfig.realtimeTools.length,
      hasEscalationDirective: !!escalationDirective,
      reasoningEffort,
      voiceStyleMood: activeConfig.voiceStyle.mood,
    });

    // Per-call provenance (Nov 17, 2026): record-only, never affects the call.
    try {
      if (isCallProvenanceEnabled()) {
        sessionState.provenance ??= new CallProvenanceRecorder(
          sessionState.id,
          { channel: 'web', pipeline: 'web-realtime', identity: sessionState.openaiClient.getSessionIdentity() },
          (id, record) => streamingSessionRepository.setProvenance(id, record)
        );
        sessionState.provenance.noteConfig({ trigger, instructions, tools: activeConfig.realtimeTools });
      }
    } catch (error) {
      logger.warn('Call provenance skipped (the call is unaffected)', {
        sessionId: sessionState.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }

  /** FEATURE_SYMPTOM_CHECK (dark): this session's symptom check (lib/symptom-check/voice.ts). */
  private startSymptomCheck(sessionState: WebSessionState, inputs: VoiceCheckInputs): void {
    sessionState.symptomCheckStarting = true;
    void startVoiceSymptomCheck(inputs, {
      sessionId: sessionState.id,
      mode: 'listener_agent',
      router: sessionState.llmRouter,
      listener: sessionState.escalationListener,
      transcriptId: () => sessionState.transcriptId,
      identityVerified: () => true,
      history: () => sessionState.llmRouter.getFormattedHistory(),
      oneTurnDirective: (directive) => sessionState.escalationListener.setOneTurnDirective(directive),
      refresh: () => {
        if (sessionState.isActive) this.applyLiveSessionConfig(sessionState, 'symptom_check_nudge');
      },
      onEscalation: () => undefined,
      busy: () => sessionState.escalationListener.getState().detected,
    })
      .then((check) => {
        sessionState.symptomCheck = check;
        if (!check) return;
        if (!sessionState.isActive) check.stop();
        sessionState.llmRouter.setSymptomCheck(check.routerHooks());
        // A check open from earlier rides the instructions from now on.
        if (sessionState.isActive && check.directive()) this.applyLiveSessionConfig(sessionState, 'symptom_check_started');
      })
      .catch(() => undefined)
      .finally(() => {
        sessionState.symptomCheckStarting = false;
      });
  }

  private async runEscalationListenerGate(
    sessionState: WebSessionState,
    transcript: string
  ): Promise<void> {
    // Jev second reader (SECOND_READER_MODE, default off; `web` is opt-in via
    // SECOND_READER_CHANNELS). Fire-and-forget; never awaited.
    void getSecondReaderRunner()
      .observePatientTurn({
        patientId: sessionState.patientId,
        transcriptId: sessionState.transcriptId,
        channel: 'web',
        promptPhase: sessionState.promptPhase,
        latestTurn: transcript,
        recentTurns: sessionState.llmRouter
          .getFormattedHistory()
          .filter((turn): turn is { role: 'user' | 'assistant'; content: string } => turn.role !== 'system')
          .slice(-5, -1),
        livePatientTurns: sessionState.llmRouter
          .getFormattedHistory()
          .filter((turn) => turn.role === 'user')
          .map((turn) => turn.content),
        hasActiveEscalation: sessionState.escalationListener.getState().detected,
      })
      .catch((error) => logger.error('Second reader patient turn failed', error, { sessionId: sessionState.id }));

    // FEATURE_SYMPTOM_CHECK (dark): the observer; the listener waits for it
    // (bounded) so its regex net reads the turn without the checked mentions.
    const symptomCheckTurn = sessionState.symptomCheck ? observeForListener(sessionState.symptomCheck, transcript) : undefined;

    if (sessionState.escalationListener.getState().detected) {
      sessionState.openaiClient.createResponse();
      return;
    }

    sessionState.openaiClient.createResponse();

    const evaluate = (view: Awaited<ReturnType<typeof observeForListener>> | null) =>
      sessionState.escalationListener.evaluateUserTurn({
        transcript,
        conversationHistory: sessionState.llmRouter.getFormattedHistory(),
        promptPhase: sessionState.promptPhase,
        ...(view?.netTranscript !== undefined ? { netTranscript: view.netTranscript } : {}),
        ...(view?.symptomCheckGate ? { symptomCheckGate: view.symptomCheckGate } : {}),
      });
    // The listener runs even if the observer fails (R2 P2-21).
    void (symptomCheckTurn ? symptomCheckTurn.then(evaluate, () => evaluate(null)) : evaluate(null))
      .then(async (evaluation) => {
        if (!evaluation.shouldEscalate || !sessionState.isActive) {
          return;
        }

        this.syncEscalationStateIntoRouter(sessionState, 'listener_escalation_detected');
        this.applyLiveSessionConfig(sessionState, 'listener_escalation_detected');
        await this.maybeHandleLateEscalationResolution(sessionState, evaluation);
      })
      .catch((error) => {
        logger.error('Web escalation listener evaluation failed', error, {
          sessionId: sessionState.id,
        });
      });
  }

  private async maybeHandleLateEscalationResolution(
    sessionState: WebSessionState,
    evaluation: EscalationEvaluationResult
  ) {
    if (!sessionState.isActive || !evaluation.shouldEscalate) {
      return;
    }

    this.syncEscalationStateIntoRouter(sessionState, 'late_listener_resolution');
    this.applyLiveSessionConfig(sessionState, 'late_listener_resolution');

    if (!sessionState.currentResponseId) {
      sessionState.openaiClient.createResponse();
      return;
    }

    sessionState.openaiClient.cancelResponse();
    sessionState.currentResponseId = undefined;
    sessionState.openaiClient.createResponse();
  }

  private getPhaseConfigMetrics(phaseConfig: VoicePhaseConfigSet): PhaseConfigMetrics {
    return {
      greeting: {
        promptLength: phaseConfig.greeting.systemPrompt.length,
        toolCount: phaseConfig.greeting.realtimeTools.length,
      },
      assessment: {
        promptLength: phaseConfig.assessment.systemPrompt.length,
        toolCount: phaseConfig.assessment.realtimeTools.length,
      },
      behavioral: {
        promptLength: phaseConfig.behavioral.systemPrompt.length,
        toolCount: phaseConfig.behavioral.realtimeTools.length,
      },
      coaching: {
        promptLength: phaseConfig.coaching.systemPrompt.length,
        toolCount: phaseConfig.coaching.realtimeTools.length,
      },
      wrap_up: {
        promptLength: phaseConfig.wrap_up.systemPrompt.length,
        toolCount: phaseConfig.wrap_up.realtimeTools.length,
      },
    };
  }

  private async evaluateAndAdvanceStage(
    sessionState: WebSessionState,
    trigger: 'response_complete' | 'checklist_tool' = 'response_complete'
  ) {
    if (!sessionState.phaseConfig) {
      return;
    }

    const advancement = computeChecklistStageAdvancement(
      sessionState.promptPhase,
      sessionState.llmRouter.getStageContext()
    );
    if (!advancement) {
      return;
    }

    const { previousPhase, nextPhase, reason, stageContext } = advancement;
    const nextConfig = sessionState.phaseConfig[nextPhase];
    sessionState.promptPhase = nextPhase;
    sessionState.setupSummary.promptPhase = nextPhase;

    if (nextPhase === 'assessment' && sessionState.patientId) {
      const lang = sessionState.language === 'es' ? 'es' : 'en';
      try {
        await Promise.all([
          ensureAssessmentWeightContext(sessionState, sessionState.llmRouter, lang),
          ensureAssessmentMedicationContext(sessionState, sessionState.llmRouter, lang),
        ]);
      } catch (error) {
        logger.error('Failed to cache assessment weight/medication context (web)', error, {
          sessionId: sessionState.id,
        });
      }
    }

    this.applyLiveSessionConfig(
      sessionState,
      trigger === 'checklist_tool' ? 'checklist_phase_advance' : 'phase_advance'
    );

    logger.info('Advanced web realtime session stage', {
      sessionId: sessionState.id,
      trigger,
      previousPhase,
      nextPhase,
      reason,
      userTurns: stageContext.userTurns,
      escalationDetected: stageContext.escalationDetected,
      patientStable: stageContext.patientStable,
      topicStatuses: stageContext.topicStatuses,
      promptLength: nextConfig.systemPrompt.length,
      toolCount: nextConfig.realtimeTools.length,
    });

    this.schedulePhaseTransitionFollowUp(sessionState, previousPhase);
  }

  private schedulePhaseTransitionFollowUp(
    sessionState: WebSessionState,
    previousPhase: VoiceConversationPhase
  ) {
    const language = sessionState.language === 'es' ? 'es' : 'en';
    sessionState.phaseTransitionDirective = buildPhaseTransitionDirective({
      previousPhase,
      nextPhase: sessionState.promptPhase,
      agenda: sessionState.llmRouter.getStageContext().agenda,
      language,
      patientStable: sessionState.llmRouter.getStageContext().patientStable,
    });
    this.applyLiveSessionConfig(sessionState, 'phase_transition_directive');

    if (this.assistantAlreadyAdvancedToNextTopic(sessionState, sessionState.promptPhase)) {
      logger.info('Suppressed proactive phase-transition handoff; assistant already advanced (web)', {
        sessionId: sessionState.id,
        previousPhase,
        nextPhase: sessionState.promptPhase,
      });
      this.clearPhaseTransitionHandoff(sessionState, 'phase_transition_already_advanced');
      return;
    }

    // greeting→assessment fires right after Heather's own greeting (which ends by
    // asking the red-flag safety question), before the patient has engaged.
    // Proactively speaking the handoff here makes her ask the symptom gate as a
    // second back-to-back turn with no pause for an answer (the double-ask). Apply
    // the directive (so the next real turn opens with the gate) but do NOT speak.
    // Mirrors the voice path (realtime.ts) which already guards with this helper.
    if (!shouldProactivelySpeakPhaseHandoff({ previousPhase, nextPhase: sessionState.promptPhase })) {
      logger.info('Suppressed proactive phase-transition handoff to avoid double-ask (web)', {
        sessionId: sessionState.id,
        previousPhase,
        nextPhase: sessionState.promptPhase,
      });
      return;
    }

    if (!sessionState.isActive || !sessionState.openaiClient.isActive()) {
      return;
    }

    if (sessionState.currentResponseId) {
      sessionState.pendingPhaseTransitionResponse = true;
      logger.info('Deferred phase-transition follow-up until current response completes (web)', {
        sessionId: sessionState.id,
        previousPhase,
        nextPhase: sessionState.promptPhase,
        currentResponseId: sessionState.currentResponseId,
      });
      return;
    }

    this.requestPhaseTransitionFollowUp(sessionState);
  }

  private requestPhaseTransitionFollowUp(sessionState: WebSessionState) {
    if (!sessionState.isActive || !sessionState.openaiClient.isActive()) {
      return;
    }

    sessionState.pendingPhaseTransitionResponse = false;
    sessionState.phaseTransitionHandoffInFlight = true;
    sessionState.openaiClient.createResponse();
    logger.info('Requested phase-transition follow-up (web)', {
      sessionId: sessionState.id,
      phase: sessionState.promptPhase,
    });
  }

  private maybeRequestPhaseTransitionResponse(sessionState: WebSessionState) {
    if (!sessionState.pendingPhaseTransitionResponse) {
      return;
    }

    if (!sessionState.isActive || !sessionState.openaiClient.isActive()) {
      sessionState.pendingPhaseTransitionResponse = false;
      return;
    }

    if (sessionState.currentResponseId) {
      return;
    }

    this.requestPhaseTransitionFollowUp(sessionState);
  }

  private clearPhaseTransitionHandoff(sessionState: WebSessionState, trigger: string) {
    if (!sessionState.phaseTransitionDirective && !sessionState.pendingPhaseTransitionResponse) {
      return;
    }

    sessionState.phaseTransitionDirective = undefined;
    sessionState.pendingPhaseTransitionResponse = false;
    this.applyLiveSessionConfig(sessionState, trigger);
  }

  private scheduleToolFollowUpDirective(
    sessionState: WebSessionState,
    functionName: string,
    result: unknown
  ) {
    const afterEscalationSuccess =
      result != null &&
      typeof result === 'object' &&
      'afterEscalationSuccess' in result &&
      typeof (result as { afterEscalationSuccess?: unknown }).afterEscalationSuccess === 'string'
        ? (result as { afterEscalationSuccess: string }).afterEscalationSuccess
        : undefined;

    const directive = buildPostToolContinuationDirective({
      functionName,
      afterEscalationSuccess,
      language: sessionState.language === 'es' ? 'es' : 'en',
      phase: sessionState.promptPhase,
      agenda: createDefaultCallAgenda(
        sessionState.llmRouter.getStageContext().topicStatuses
      ),
    });
    if (!directive) {
      return;
    }

    sessionState.toolFollowUpDirective = directive;
    this.applyLiveSessionConfig(sessionState, 'tool_follow_up_directive');
  }

  private clearToolFollowUpDirective(sessionState: WebSessionState, trigger: string) {
    if (!sessionState.toolFollowUpDirective) {
      return;
    }
    sessionState.toolFollowUpDirective = undefined;
    this.applyLiveSessionConfig(sessionState, trigger);
  }

  private assistantAlreadyAdvancedToNextTopic(
    sessionState: WebSessionState,
    nextPhase: VoiceConversationPhase
  ): boolean {
    return didAssistantAlreadyAdvanceToNextTopic({
      assistantText: sessionState.llmRouter.getLastAssistantTurnText(),
      nextPhase,
      agenda: sessionState.llmRouter.getStageContext().agenda,
      language: sessionState.language === 'es' ? 'es' : 'en',
    });
  }

  private async ensureTranscript(
    sessionState: WebSessionState,
  ): Promise<void> {
    if (sessionState.transcriptId) {
      return;
    }

    if (sessionState.transcriptCreationPromise) {
      await sessionState.transcriptCreationPromise;
      return;
    }

    sessionState.transcriptCreationPromise = (async () => {
      const existingTranscript = await this.findExistingTranscript(sessionState);
      if (existingTranscript) {
        sessionState.transcriptId = existingTranscript.id;
        sessionState.llmRouter.setTranscriptId(existingTranscript.id);
        sessionState.escalationListener.setTranscriptId(existingTranscript.id);
        this.sendSessionInfo(sessionState);
        return;
      }

      const transcript = await transcriptRepository.create({
        patientId: sessionState.patientId,
        conversationId: sessionState.conversationId || randomUUID(),
        messages: [],
        channel: 'web',
        createdByUserId: sessionState.userId,
        visitorId: sessionState.visitorId,
        experience: sessionState.experience,
        termsAcceptedAt: sessionState.termsAcceptedAt,
        termsVersion: sessionState.termsVersion,
        systemPatientPrompt: sessionState.sessionContext || undefined,
        assistantPrompt: sessionState.sessionProtocol || undefined,
      });

      sessionState.transcriptId = transcript.id;
      sessionState.llmRouter.setTranscriptId(transcript.id);
      sessionState.escalationListener.setTranscriptId(transcript.id);
      this.sendSessionInfo(sessionState);

      logger.info('Created transcript for web realtime session', {
        sessionId: sessionState.id,
        transcriptId: transcript.id,
        patientId: sessionState.patientId,
        createdByUserId: sessionState.userId,
        visitorId: sessionState.visitorId,
      });
    })()
      .catch((error) => {
        logger.error('Failed to create transcript for web realtime session', error, {
          sessionId: sessionState.id,
          patientId: sessionState.patientId,
        });
      })
      .finally(() => {
        sessionState.transcriptCreationPromise = undefined;
      });

    await sessionState.transcriptCreationPromise;
  }

  private async findExistingTranscript(sessionState: WebSessionState) {
    if (sessionState.userId && sessionState.conversationId) {
      return transcriptRepository.findByConversationIdAndUserId(
        sessionState.conversationId,
        sessionState.userId
      );
    }

    if (sessionState.visitorId && sessionState.conversationId) {
      return transcriptRepository.findByConversationIdAndVisitorId(
        sessionState.conversationId,
        sessionState.visitorId
      );
    }

    return undefined;
  }

  private sendSessionInfo(sessionState: WebSessionState) {
    this.sendToClient(sessionState.ws, {
      type: 'session_info',
      sessionId: sessionState.id,
      transcriptId: sessionState.transcriptId,
      patientId: sessionState.patientId,
    });
  }

  private sendPlaygroundToolEvent(
    sessionState: WebSessionState,
    payload: {
      status: 'called' | 'completed' | 'error';
      callId?: string;
      name?: string;
      arguments?: unknown;
      result?: unknown;
    }
  ) {
    if (!payload.name) {
      return;
    }
    const escalationToolNames = new Set(
      getPlaygroundVoiceEscalationToolNames(sessionState.agentProfile)
    );
    const registeredToolNames = new Set(
      getPlaygroundVoiceRealtimeTools(sessionState.agentProfile).map((tool) => tool.name)
    );
    if (!escalationToolNames.has(payload.name) && !registeredToolNames.has(payload.name)) {
      return;
    }
    this.sendToClient(sessionState.ws, {
      type: 'tool_event',
      toolType: escalationToolNames.has(payload.name) ? 'escalation' : 'tool',
      at: new Date().toISOString(),
      ...payload,
    });
  }

  private setupOpenAIHandlers(sessionState: WebSessionState) {
    const { openaiClient, ws } = sessionState;

    openaiClient.on('audio_delta', (data) => {
      if (
        this.isSuppressedResponse(sessionState, data.responseId) ||
        sessionState.bargeInActive ||
        data.responseId === sessionState.interruptedResponseId
      ) {
        return;
      }

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'audio',
            data: data.delta,
            responseId: data.responseId,
          })
        );
      }
    });

    // Forward text (transcripts/responses)
    openaiClient.on('transcript_complete', (data) => {
      // Phantom-transcript guard: drop ASR hallucinations that echo the
      // transcription hint on silence ("Hi, my name is Heather…") and echo of
      // Heather's own voice, so she does not respond to words never spoken.
      if (isLikelyPhantomTranscript(data.transcript, { lastAssistantText: sessionState.llmRouter.getLastAssistantTurnText() })) {
        logger.warn('Dropping likely phantom transcript (web)', {
          sessionId: sessionState.id,
          transcript: data.transcript,
        });
        return;
      }
      sessionState.mode = 'voice';
      sessionState.pendingTurnStartedAt = Date.now();
      this.sendToClient(ws, {
        type: 'transcript',
        role: 'user',
        text: data.transcript,
      });
      sessionState.lastUserTranscript = data.transcript;
      sessionState.llmRouter.startUserTurn(data.transcript);
      if (!isSimplePlaygroundRealtimeProfile(sessionState.agentProfile)) {
        void this.runEscalationListenerGate(sessionState, data.transcript);
      }
    });

    // Also handle text input transcripts (from sendUserTextMessage)
    // OpenAI sends 'conversation.item.input_audio_transcription.completed' for audio
    // For text input, we might get 'response.done' with the input?
    // Actually, for text input, we already know what we sent.
    // But we might want to echo it back as a 'transcript' if we want a unified view.

    // AI response audio transcript deltas (text version of what the AI is saying in voice mode)
    // Route these to the LLM router so assistant turns are captured in the transcript.
    openaiClient.on('transcript_delta', (data) => {
      if (
        this.isSuppressedResponse(sessionState, data.responseId) ||
        sessionState.bargeInActive ||
        data.responseId === sessionState.interruptedResponseId
      ) {
        return;
      }
      sessionState.llmRouter.onTokenDelta(data.delta, data.timestamp);
    });

    openaiClient.on('text_delta', (data) => {
      if (
        this.isSuppressedResponse(sessionState, data.responseId) ||
        sessionState.bargeInActive ||
        data.responseId === sessionState.interruptedResponseId
      ) {
        return;
      }
      this.sendToClient(ws, {
        type: 'text_delta',
        delta: data.delta,
      });
      sessionState.llmRouter.onTokenDelta(data.delta, data.timestamp);
    });

    openaiClient.on('text_done', (data) => {
      if (
        this.isSuppressedResponse(sessionState, data.responseId) ||
        data.responseId === sessionState.interruptedResponseId
      ) {
        return;
      }

      if (sessionState.mode === 'voice') {
        return;
      }

      const followups = sessionState.experience === 'patient-chat'
        ? generateAnchoredFollowups({
            language: sessionState.language,
            history: sessionState.llmRouter.getFormattedHistory(),
            patientContext: sessionState.patientContextForPrompt,
            limit: 4,
          })
        : undefined;
      const latencyMs = sessionState.pendingTurnStartedAt
        ? Date.now() - sessionState.pendingTurnStartedAt
        : undefined;
      sessionState.pendingTurnStartedAt = undefined;

      sessionState.llmRouter.onResponseComplete(data.text);
      this.saveTranscript(sessionState).catch((err) => {
        logger.error('Failed to save transcript after response', err);
      });

      this.sendToClient(ws, {
        type: 'text_done',
        text: data.text,
        followups,
        messageId: randomUUID(),
        latencyMs,
        mode: sessionState.mode,
        responseId: data.responseId,
      });
    });

    openaiClient.on('response_done', (data: any) => {
      logger.info('Playground realtime token usage', {
        sessionId: sessionState.id,
        responseId: data.responseId,
        status: data.status,
        usage: data.usage,
        setup: sessionState.setupSummary,
        patientId: sessionState.patientId,
        transcriptId: sessionState.transcriptId,
      });
      recordLlmUsage({
        feature: 'voice_web',
        model: sessionState.setupSummary.realtimeModel,
        usage: usageFromRealtime(data.usage),
        status: realtimeUsageStatus(data.status),
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
        transcriptId: sessionState.transcriptId,
      });
    });

    // Handle audio transcript done - this fires when the assistant finishes speaking
    // The transcript is the text version of what was said via voice
    openaiClient.on('audio_transcript_done', (data) => {
      if (sessionState.mode !== 'voice') {
        return;
      }

      if (
        this.isSuppressedResponse(sessionState, data.responseId) ||
        data.responseId === sessionState.interruptedResponseId
      ) {
        return;
      }

      this.stagePendingAssistantPlaybackCommit(sessionState, data.transcript, data.responseId);
      const followups = sessionState.experience === 'patient-chat'
        ? generateAnchoredFollowups({
            language: sessionState.language,
            history: sessionState.llmRouter.getFormattedHistory(),
            patientContext: sessionState.patientContextForPrompt,
            limit: 4,
          })
        : undefined;
      const latencyMs = sessionState.pendingTurnStartedAt
        ? Date.now() - sessionState.pendingTurnStartedAt
        : undefined;
      sessionState.pendingTurnStartedAt = undefined;
      this.sendToClient(ws, {
        type: 'text_done',
        text: data.transcript,
        followups,
        messageId: randomUUID(),
        latencyMs,
        mode: sessionState.mode,
        responseId: data.responseId,
      });
    });

    openaiClient.on('response_created', (data) => {
      if (
        (sessionState.currentResponseId && sessionState.currentResponseId !== data.responseId) ||
        sessionState.pendingAssistantPlaybackCommit?.responseId === data.responseId
      ) {
        sessionState.suppressedResponseIds.add(data.responseId);
        return;
      }

      sessionState.suppressedResponseIds.delete(data.responseId);
      sessionState.bargeInActive = false;
      if (sessionState.interruptedResponseId !== data.responseId) {
        sessionState.interruptedResponseId = undefined;
      }
      sessionState.currentResponseId = data.responseId;
    });

    openaiClient.on('response_done', (data) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        sessionState.suppressedResponseIds.delete(data.responseId);
        if (data.responseId === sessionState.interruptedResponseId) {
          sessionState.interruptedResponseId = undefined;
          sessionState.bargeInActive = false;
        }
        return;
      }

      if (data.responseId === sessionState.currentResponseId) {
        sessionState.currentResponseId = undefined;
      }
      if (data.status === 'cancelled') {
        if (sessionState.mode === 'voice') {
          const partialText = sessionState.llmRouter.getCurrentTurnDraft();
          if (partialText) {
            this.stagePendingAssistantPlaybackCommit(sessionState, partialText, data.responseId);
            this.sendToClient(ws, {
              type: 'text_done',
              text: partialText,
              messageId: randomUUID(),
              mode: sessionState.mode,
              responseId: data.responseId,
            });
          }
        }
        if (data.responseId === sessionState.interruptedResponseId) {
          sessionState.interruptedResponseId = undefined;
          sessionState.bargeInActive = false;
        }
      } else if (data.responseId === sessionState.interruptedResponseId) {
        sessionState.interruptedResponseId = undefined;
        sessionState.bargeInActive = false;
      }
      this.maybeRequestPhaseTransitionResponse(sessionState);
    });

    openaiClient.on('function_call_done', async (data) => {
      // Handle function call via router (escalations)
      let functionName = data.name;
      let parsedArgumentsForDashboard: unknown;
      // Reuse logic from RealtimeVoiceServer to infer function name if missing
      if (!data.name || functionName?.startsWith('item_')) {
        try {
          const args = JSON.parse(data.arguments);
          parsedArgumentsForDashboard = args;
          if (args.promptType || args.level || args.reason) {
            functionName = 'create_escalation';
          } else if (args.weightLbs) {
            functionName = 'log_daily_weight';
          } else if (args.medicationName) {
            functionName = 'log_medication_adherence';
          } else if (args.query) {
            functionName = 'query_patient_education';
          } else if (
            args.field &&
            (GET_PATIENT_CONTEXT_FIELD_NAMES as readonly string[]).includes(args.field)
          ) {
            functionName = 'get_patient_context';
          } else if (
            args.topic &&
            [
              'medications',
              'weight',
              'symptoms',
              'diet',
              'activity',
              'sdoh',
              'caregiver',
              'communication',
              'goals',
              'scheduling',
              'other',
            ].includes(args.topic)
          ) {
            functionName = 'get_patient_memory_topic';
          } else if (args.category && args.stage) {
            functionName = 'select_motivational_strategy';
          } else if (args.category && args.questionType) {
            functionName = 'build_motivational_question';
          }
        } catch (e) {
          // ignore parse errors
        }
      }
      if (parsedArgumentsForDashboard === undefined) {
        try {
          parsedArgumentsForDashboard = data.arguments ? JSON.parse(data.arguments) : {};
        } catch {
          parsedArgumentsForDashboard = data.arguments;
        }
      }

      this.sendPlaygroundToolEvent(sessionState, {
        status: 'called',
        callId: data.callId,
        name: functionName,
        arguments: parsedArgumentsForDashboard,
      });

      const result =
        functionName === 'create_escalation' &&
        !isSimplePlaygroundRealtimeProfile(sessionState.agentProfile)
          ? await sessionState.escalationListener.handleAssistantRequestedEscalation(
              data.arguments
            )
          : await sessionState.llmRouter.onFunctionCall(
              data.callId,
              functionName,
              data.arguments,
              // Without this the weight transcript cross-check (a spoken "271"
              // logged as 71) never fires on the web path.
              { reportedTranscript: sessionState.lastUserTranscript }
            );

      if (result) {
        this.sendPlaygroundToolEvent(sessionState, {
          status: 'completed',
          callId: data.callId,
          name: functionName,
          arguments: parsedArgumentsForDashboard,
          result,
        });
        if (functionName === 'create_escalation') {
          this.syncEscalationStateIntoRouter(sessionState, 'assistant_tool_call');
          this.clearToolFollowUpDirective(sessionState, 'escalation_tool_complete');
          this.applyLiveSessionConfig(sessionState, 'assistant_tool_call');
        }
        openaiClient.sendFunctionResult(data.callId, result);

        const toolResultFailed =
          result == null ||
          (typeof result === 'object' && result !== null && 'error' in result);
        if (
          functionName &&
          functionName !== 'create_escalation' &&
          functionName !== 'end_conversation' &&
          !toolResultFailed
        ) {
          this.scheduleToolFollowUpDirective(sessionState, functionName, result);
        }
        if (
          sessionState.pendingPhaseTransitionResponse &&
          functionName === 'mark_checklist_topic'
        ) {
          logger.info('Skipping checklist tool continuation; phase-transition handoff pending (web)', {
            sessionId: sessionState.id,
            callId: data.callId,
          });
        } else if (
          functionName === 'mark_checklist_topic' &&
          this.assistantAlreadyAdvancedToNextTopic(sessionState, sessionState.promptPhase)
        ) {
          logger.info('Skipping checklist tool continuation; assistant already asked the next topic question (web)', {
            sessionId: sessionState.id,
            callId: data.callId,
            nextPhase: sessionState.promptPhase,
          });
          this.clearToolFollowUpDirective(sessionState, 'tool_follow_up_already_advanced');
        } else {
          openaiClient.createResponse();
        }
      }
    });

    openaiClient.on('error', (error) => {
      logger.error('OpenAI Realtime API error in web session', error, {
        sessionId: sessionState.id,
        currentResponseId: sessionState.currentResponseId,
      });
    });

    // Handle speech started for interruption (barge-in).
    //
    // OpenAI server VAD is configured with interruptResponse:false on the web
    // path, so it never auto-cancels — we cancel manually here. Previously this
    // fired on the FIRST VAD frame, with no debounce: a brief TTS echo picked up
    // by the browser mic, a breath, or a backchannel ("mm-hm") cancelled Heather
    // mid-response. She'd start a sentence, cut herself off, and the cancelled
    // turn left dead air until the next turn generated a reply — exactly the
    // "starts to speak, stops, long silence" behavior reported.
    //
    // Mirror the phone path: only treat sustained speech (>= bargeInMinSpeechMs)
    // while Heather is actually responding as a real barge-in. A short blip
    // clears on speech_stopped before the timer fires, so she keeps talking.
    const webBargeInMinSpeechMs = getVoiceBargeInMinSpeechMs();
    const clearWebBargeInTimer = () => {
      if (sessionState.webBargeInTimer) {
        clearTimeout(sessionState.webBargeInTimer);
        sessionState.webBargeInTimer = undefined;
      }
    };
    openaiClient.on('speech_started', (_data) => {
      logger.info('🎤 User started speaking (web client)', { sessionId: sessionState.id });

      // Nothing playing → ordinary listening, no barge-in to debounce.
      if (!sessionState.isActive || !sessionState.currentResponseId) {
        return;
      }

      // Debounce before cutting Heather off. speech_started also fires on a
      // breath, a cough, a backchannel ("mm-hm"), or the echo of her own voice;
      // barging in on the first onset truncated her mid-sentence and she then
      // re-opened a new one — the self-interruption reported on browser calls.
      // Wait for SUSTAINED speech, and let speech_stopped inside the window
      // cancel it. This mirrors the phone path's debounce (ba3d2f8); the browser
      // path had regressed to an immediate barge-in with the timer left as dead
      // code below a stray return. A timer already armed → same speech run.
      if (sessionState.webBargeInTimer) {
        return;
      }
      sessionState.webBargeInTimer = setTimeout(() => {
        sessionState.webBargeInTimer = undefined;

        // Re-check at fire time: the response may have finished cleanly during
        // the debounce window, in which case there's nothing to interrupt.
        if (!sessionState.isActive || !sessionState.currentResponseId) {
          return;
        }

        logger.info('🎤 Sustained user speech — barging in (web client)', {
          sessionId: sessionState.id,
          bargeInMinSpeechMs: webBargeInMinSpeechMs,
        });

        // Canonical barge-in — same helper the client-initiated interrupt uses,
        // so suppressedResponseIds/bargeInActive bookkeeping stays consistent.
        this.triggerBrowserBargeIn(sessionState, 'speech_started');
      }, webBargeInMinSpeechMs);
    });

    // Speech ended before the debounce elapsed → it was a blip/backchannel/echo,
    // not a real interruption. Cancel the pending barge-in so Heather continues.
    openaiClient.on('speech_stopped', (_data) => {
      clearWebBargeInTimer();
    });
  }

  private setupLLMHandlers(sessionState: WebSessionState) {
    const { llmRouter } = sessionState;

    // Save transcript after each user turn so the DB is always up-to-date
    // (mirrors the incremental save logic in RealtimeVoiceServer)
    llmRouter.on('user_turn_started', async () => {
      if (!sessionState.transcriptId) {
        await this.ensureTranscript(sessionState);
      }

      const transcriptIdForSpeech = sessionState.transcriptId;
      if (transcriptIdForSpeech) {
        try {
          const history = llmRouter.getHistory();
          const messages = history.map(turn => ({
            role: turn.role,
            content: turn.content,
            timestamp: turn.timestamp,
          }));
          await transcriptRepository.update(transcriptIdForSpeech, messages);
          if (sessionState.patientId) {
            setImmediate(() => emitTranscriptUpdated(transcriptIdForSpeech));
          }
        } catch (error) {
          logger.error('Failed to update transcript after user turn', error, {
            transcriptId: transcriptIdForSpeech,
          });
        }
      }
    });

    // Save transcript after each assistant response (captures the agent reply)
    llmRouter.on('response_complete', async (data) => {
      if (!sessionState.transcriptId) {
        await this.ensureTranscript(sessionState);
      }

      const transcriptIdForResponse = sessionState.transcriptId;
      if (transcriptIdForResponse) {
        try {
          const history = llmRouter.getHistory();
          const messages = history.map(turn => ({
            role: turn.role,
            content: turn.content,
            timestamp: turn.timestamp,
          }));
          await transcriptRepository.update(transcriptIdForResponse, messages);
          if (sessionState.patientId) {
            setImmediate(() => emitTranscriptUpdated(transcriptIdForResponse));
          }
        } catch (error) {
          logger.error('Failed to update transcript after assistant response', error, {
            transcriptId: transcriptIdForResponse,
          });
        }
      }

      sessionState.escalationListener.observeAssistantTurn(data.fullText);

      // Jev second reader: independent read of Heather's own turn.
      void getSecondReaderRunner()
        .observeAssistantTurn({
          patientId: sessionState.patientId,
          transcriptId: sessionState.transcriptId,
          channel: 'web',
          text: data.fullText,
        })
        .catch((error) => logger.error('Second reader assistant turn failed', error, { sessionId: sessionState.id }));

      if (sessionState.phaseTransitionHandoffInFlight) {
        sessionState.phaseTransitionHandoffInFlight = false;
        this.clearPhaseTransitionHandoff(sessionState, 'phase_transition_spoken');
      }

      if (sessionState.toolFollowUpDirective) {
        // 2.2 (2026-08-20): the weight escalation is created inside the weight
        // tool itself, so there is no URGENT-WEIGHT hold-open state anymore —
        // every post-tool directive clears once Heather has spoken.
        this.clearToolFollowUpDirective(sessionState, 'tool_follow_up_spoken');
      }

      void this.evaluateAndAdvanceStage(sessionState, 'response_complete');
    });

    llmRouter.on('function_call_complete', async (data) => {
      if (
        isChecklistStageAdvancementTool(data.functionName) &&
        !shouldDeferChecklistAdvanceForWeightEscalation(data.functionName, data.result)
      ) {
        void this.evaluateAndAdvanceStage(sessionState, 'checklist_tool');
        if (sessionState.pendingPhaseTransitionResponse) {
          return;
        }
      }
    });

    llmRouter.on('conversation_ended', (data) => {
      logger.info('Web conversation end requested by assistant', {
        sessionId: sessionState.id,
        reason: data.reason,
        farewellSpoken: data.farewellSpoken,
      });

      this.sendToClient(sessionState.ws, {
        type: 'conversation_ended',
        reason: data.reason,
      });

      setTimeout(() => {
        if (sessionState.ws.readyState === WebSocket.OPEN) {
          sessionState.ws.close(1000, 'assistant_ended');
        }
      }, 1200);
    });
  }

  private setupEscalationListenerHandlers(sessionState: WebSessionState) {
    const { escalationListener } = sessionState;

    escalationListener.on('state_changed', () => {
      this.syncEscalationStateIntoRouter(sessionState, 'listener_state_changed');
      this.applyLiveSessionConfig(sessionState, 'listener_state_changed');
    });

    escalationListener.on('guardrail_warning', (data) => {
      logger.warn('Web escalation listener guardrail warning', {
        sessionId: sessionState.id,
        reason: data.reason,
        textPreview: typeof data.text === 'string' ? data.text.substring(0, 200) : undefined,
      });
    });

    escalationListener.on('escalation_complete', () => {
      this.sendToClient(sessionState.ws, {
        type: 'system',
        text: 'Care-team escalation is active. Wrapping up the conversation.',
      });
    });
  }

  private sendToClient(ws: WebSocket, message: any) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private isSuppressedResponse(
    sessionState: WebSessionState,
    responseId?: string
  ): boolean {
    return !!responseId && sessionState.suppressedResponseIds.has(responseId);
  }

  private triggerBrowserBargeIn(
    sessionState: WebSessionState,
    reason: 'speech_started' | 'client_interrupt'
  ) {
    const responseId = sessionState.currentResponseId;
    if (!responseId) {
      return;
    }

    sessionState.bargeInActive = true;
    sessionState.interruptedResponseId = responseId;
    sessionState.suppressedResponseIds.add(responseId);
    sessionState.currentResponseId = undefined;
    sessionState.pendingAssistantPlaybackCommit = undefined;

    this.sendToClient(sessionState.ws, {
      type: 'interrupt',
      responseId,
    });

    logger.info('Playground barge-in detected', {
      sessionId: sessionState.id,
      responseId,
      reason,
      voiceProvider: sessionState.voiceProvider,
    });
  }

  private stagePendingAssistantPlaybackCommit(
    sessionState: WebSessionState,
    text: string,
    responseId?: string
  ) {
    const normalizedText = text.trim();
    if (!normalizedText) {
      return;
    }

    sessionState.pendingAssistantPlaybackCommit = {
      text: normalizedText,
      responseId,
    };
  }

  private async finalizePendingAssistantPlaybackCommit(
    sessionState: WebSessionState,
    responseId?: string
  ) {
    const pending = sessionState.pendingAssistantPlaybackCommit;
    if (!pending) {
      return;
    }

    if (responseId && pending.responseId && pending.responseId !== responseId) {
      return;
    }

    sessionState.pendingAssistantPlaybackCommit = undefined;
    if (pending.responseId) {
      sessionState.suppressedResponseIds.delete(pending.responseId);
      if (sessionState.interruptedResponseId === pending.responseId) {
        sessionState.interruptedResponseId = undefined;
      }
    }
    sessionState.llmRouter.onResponseComplete(pending.text);
    await this.saveTranscript(sessionState);
  }

  /**
   * Save conversation history to transcript in database
   */
  private async saveTranscript(sessionState: WebSessionState) {
    if (!sessionState.transcriptId) {
      await this.ensureTranscript(sessionState);
    }

    if (!sessionState.transcriptId) {
      logger.warn('No transcriptId to save', { sessionId: sessionState.id });
      return;
    }

    try {
      // Get formatted conversation history from LLM router (includes system messages)
      const messages = sessionState.llmRouter.getFormattedHistory();

      logger.info('Saving transcript', {
        transcriptId: sessionState.transcriptId,
        sessionId: sessionState.id,
        messageCount: messages.length,
        roles: messages.map(m => m.role).join(','),
      });

      await transcriptRepository.update(sessionState.transcriptId, messages);
      if (sessionState.patientId) {
        setImmediate(() => emitTranscriptUpdated(sessionState.transcriptId!));
      }
      logger.info('Saved transcript', {
        transcriptId: sessionState.transcriptId,
        messageCount: messages.length,
      });
    } catch (error) {
      logger.error('Failed to save transcript', error, {
        sessionId: sessionState.id,
        transcriptId: sessionState.transcriptId,
      });
    }
  }

  private async cleanupSession(sessionState: WebSessionState) {
    sessionState.isActive = false;
    endCallHintsForSession(sessionState.id);
    // Symptom check (FEATURE_SYMPTOM_CHECK; off = no I/O): a check still asking escalates (C24).
    void endSymptomChecksForConversation(sessionState.id, { checkIds: sessionState.symptomCheck?.touchedCheckIds() }).catch(() => undefined);
    endCallThinking(sessionState.id, sessionState.transcriptId);
    sessionState.symptomCheck?.stop();
    if (sessionState.webBargeInTimer) {
      clearTimeout(sessionState.webBargeInTimer);
      sessionState.webBargeInTimer = undefined;
    }
    sessionState.backgroundAgent.onSessionEnd(sessionState.llmRouter.getHistory());

    // Save final transcript before cleanup
    logger.info('cleanupSession called', {
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      transcriptId: sessionState.transcriptId,
      userId: sessionState.userId,
    });

    if (sessionState.transcriptId) {
      await this.saveTranscript(sessionState);
      logger.info('Finalized transcript on session cleanup', {
        sessionId: sessionState.id,
        transcriptId: sessionState.transcriptId,
        userId: sessionState.userId,
      });
    } else {
      logger.info('No transcriptId on cleanup; nothing to save', {
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
        userId: sessionState.userId,
      });
    }

    // Generate care management note if we have a transcript and patient
    if (sessionState.transcriptId && sessionState.patientId) {
      try {
        const transcript = await transcriptRepository.findById(sessionState.transcriptId);
        const patient = await patientRepository.findById(sessionState.patientId);

        if (transcript && patient) {
          // Check if there are actual conversation messages (not just system)
          const hasConversation = Array.isArray(transcript.messages) &&
            transcript.messages.some((m: any) => m.role === 'user' || m.role === 'assistant');

          if (hasConversation) {
            logger.info('Generating care management note', {
              sessionId: sessionState.id,
              patientId: sessionState.patientId,
              transcriptId: sessionState.transcriptId,
            });

            const note = await generateCareManagementNote({
              patient,
              transcript,
              channel: 'voice',
              outcome: 'completed',
              startedAt: sessionState.startedAt,
              endedAt: new Date(),
              careManagerName: 'AI Care Companion',
            });

            await aiInteractionRepository.create({
              patientId: sessionState.patientId,
              interactionType: 'care_mgmt_followup',
              channel: 'voice',
              status: 'completed',
              summary: note,
              clinicalFlags: null,
              sentiment: null,
              startedAt: sessionState.startedAt,
              endedAt: new Date(),
            });

            logger.info('Care management note saved', {
              sessionId: sessionState.id,
              patientId: sessionState.patientId,
            });
          }
        }
      } catch (error) {
        logger.error('Failed to generate care management note', error, {
          sessionId: sessionState.id,
        });
        // Don't throw - cleanup should continue even if note generation fails
      }
    }

    if (sessionState.openaiClient) {
      sessionState.openaiClient.close();
    }
    this.sessions.delete(sessionState.id);

    await streamingSessionRepository.update(sessionState.id, {
      status: 'completed',
      endedAt: new Date(),
    });
  }

  getActiveSessions(): number {
    return this.sessions.size;
  }

  /**
   * Graceful drain for deploys/restarts: stop accepting new sessions and wait
   * for in-flight sessions to end naturally up to `timeoutMs`, then force-close
   * whatever remains. Returns once the server has fully closed.
   */
  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    const initial = this.sessions.size;
    logger.info('Draining Web Realtime WebSocket Server', {
      activeSessions: initial,
      timeoutMs,
    });

    if (initial > 0) {
      const start = Date.now();
      const pollMs = 500;
      while (this.sessions.size > 0 && Date.now() - start < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }

      if (this.sessions.size > 0) {
        logger.warn('Drain timeout reached; force-closing remaining web sessions', {
          remainingSessions: this.sessions.size,
          waitedMs: Date.now() - start,
        });
      } else {
        logger.info('All web sessions drained gracefully', {
          waitedMs: Date.now() - start,
        });
      }
    }

    this.close();
  }

  close() {
    logger.info('Closing Web Realtime WebSocket Server');
    for (const session of this.sessions.values()) {
      this.cleanupSession(session);
    }
    this.wss.close();
  }
}
