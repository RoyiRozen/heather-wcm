/**
 * Voice Routes
 * Handles Twilio voice webhooks for streaming calls
 */

import express from 'express';
import { parseVoiceEngine, resolveVoiceEngine, voiceStreamEndpointForEngine } from '../lib/voice-engine';
import type { NextFunction, Request, Response } from 'express';
import { createLogger, runWithLogContext } from '../../../../packages/common/src/logger';
import {
  assertAutomatedContactAllowed,
  resolveOutboundDialTarget,
} from '../../../../packages/storage/src/lib/outbound-dial-target';
import { isOutreachOnHold } from '../../../../packages/storage/src/lib/outreach-hold';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { amdSkipPatientFor } from '../../../../packages/storage/src/lib/amd-skip-patient';
import { runWithVoiceCallContext } from '../lib/voice-log-context';
import { contactRefusalResponse } from '../lib/contact-refusal';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { resolveInboundCaller } from '../../../../packages/storage/src/lib/inbound-caller-resolution';
import { refreshTrialPatientIfNeeded } from '../../../../packages/storage/src/trial-patient';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { devPatientTestingRepository } from '../../../../packages/storage/src/repositories/dev-patient-testing-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { callRecordingRepository } from '../../../../packages/storage/src/repositories/call-recording-repository';
import { createVoiceClient } from '../../../../packages/transport/src/voice-client';
import { createTTSClient } from '../../../../packages/transport/src/tts-client';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { createOpenAIClient } from '../../../../packages/models/src/openai-client';
import { HFPromptBuilder } from '../../../../packages/models/src/prompt-builder';
import { enforcePatientResponseGuardrails } from '../../../../packages/models/src/patient-response-guardrails';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import { globalMetrics } from '../metrics/latency';
import { twimlFallback } from '../fallback/twiml-interruptible';
import {
  CARE_COMPANION_INTRO_EN,
  CARE_COMPANION_INTRO_ES,
  CARE_COMPANION_OUTBOUND_OPENING_EN,
} from '../../../../packages/models/src/language-guidelines';
import { getCartesiaApiKey, resolveRealtimeVoiceConfig } from '../../../../packages/transport/src';
import { requireAdmin, requireAuth, requireCareTeamOrDeveloper } from '../middleware/auth';
import { patientVisibleInScope } from '../middleware/org-scope';
import { publicApiRateLimit, twilioWebhookRateLimit } from '../middleware/rate-limit';
import posthog from '../lib/posthog';
import {
  resolveOutboundVoiceGreetingMode,
  type VoiceGreetingMode,
} from '../lib/voice-greeting-mode';
import { resolveVoicePipeline, type VoicePipeline } from '../lib/voice-pipeline-flags';
import { isPublicBaseUrl } from '../voice-lab/urls';
import { blockPilotPatientInitiatedLiveVoice, hidePilotPrivilegedDiagnostics, requirePilotWorkforceAuth } from '../middleware/pilot-runtime';
import { requireTwilioSignature } from '../middleware/twilio-signature';
import { startNurseLine } from '../lib/nurse-line/runner';
import { isPatientClockAllowed } from '../lib/internal-call-request';
import {
  buildConnectOpenTag,
  buildStreamEndedTwiml,
  buildStreamStatusAttributes,
  decideStreamEnded,
  isVoiceStreamResumeEnabled,
  voiceStreamRegistry,
} from '../lib/voice-stream-resume';

const logger = createLogger('voice-routes');
const router = express.Router();
const stripTrailingSlash = (value: string): string => value.replace(/\/+$/, '');
type ProductionEscalationModeOverride = 'triage_tool' | 'assistant_tools';
type ProductionNoiseReductionOverride = 'off' | 'near_field' | 'far_field';
const VALID_PRODUCTION_ESCALATION_MODES: ReadonlySet<ProductionEscalationModeOverride> =
  new Set(['triage_tool', 'assistant_tools']);
const VALID_PRODUCTION_NOISE_REDUCTION: ReadonlySet<ProductionNoiseReductionOverride> =
  new Set(['off', 'near_field', 'far_field']);

const ED_PILOT_DAY1_SMS =
  "Hi, this is your care team following up after your emergency department visit. Heather will call you in 5 min to schedule your follow-up appointment";

function normalizeProductionEscalationMode(
  value: unknown
): ProductionEscalationModeOverride | undefined {
  return typeof value === 'string' &&
    VALID_PRODUCTION_ESCALATION_MODES.has(value as ProductionEscalationModeOverride)
    ? (value as ProductionEscalationModeOverride)
    : undefined;
}

function normalizeProductionNoiseReduction(
  value: unknown
): ProductionNoiseReductionOverride | undefined {
  return typeof value === 'string' &&
    VALID_PRODUCTION_NOISE_REDUCTION.has(value as ProductionNoiseReductionOverride)
    ? (value as ProductionNoiseReductionOverride)
    : undefined;
}

const getVoiceBaseUrl = (): string => {
  const rawBase = process.env.BASE_URL || 'http://localhost:3000';
  const normalized = /^https?:\/\//.test(rawBase) ? rawBase : `https://${rawBase}`;
  return stripTrailingSlash(normalized);
};

const getVoiceWebSocketEndpoint = (): string => {
  const override = process.env.VOICE_WS_URL?.trim();
  if (override) {
    const normalizedOverride = override.startsWith('ws://') || override.startsWith('wss://')
      ? override
      : override.startsWith('https://')
        ? override.replace(/^https:\/\//, 'wss://')
        : override.startsWith('http://')
          ? override.replace(/^http:\/\//, 'ws://')
          : `wss://${override}`;
    return stripTrailingSlash(normalizedOverride);
  }

  const baseUrl = getVoiceBaseUrl();
  const wsBase = baseUrl
    .replace(/^https:\/\//, 'wss://')
    .replace(/^http:\/\//, 'ws://');

  return `${wsBase}/ws/voice`;
};

const getRecordingStatusCallbackUrl = (): string =>
  `${getVoiceBaseUrl()}/webhooks/twilio/recording-status`;

const recordingsDisabled =
  process.env.ENABLE_CALL_RECORDING === 'false';

/**
 * Insert a `pending` call_recordings row and ask Twilio to start a mixed
 * mono mp3 recording. Best-effort: any failure is logged but never thrown
 * so it cannot break the call setup path.
 */
const beginCallRecording = async (params: {
  callSid: string;
  sessionId: string;
  patientId?: string | null;
  /**
   * When true, recording was already enabled at call-creation time
   * (record-from-answer via makeCall), so we only insert the pending row and let
   * Twilio's recording-status callback flip it to `stored`. Use this for
   * outbound calls to avoid the recordings.create() "Call is not in-progress"
   * race. When false (inbound, where TwiML is fetched once the call is already
   * in-progress) we start the recording explicitly.
   */
  recordViaCallCreate?: boolean;
}): Promise<void> => {
  if (recordingsDisabled) {
    return;
  }
  if (!voiceClient) {
    return;
  }

  const { callSid, sessionId, patientId, recordViaCallCreate } = params;

  try {
    await callRecordingRepository.create({
      callSid,
      sessionId,
      patientId: patientId ?? null,
      status: 'pending',
    });
  } catch (error) {
    logger.error('Failed to insert pending call_recordings row', error, {
      callSid,
      sessionId,
    });
    // Continue — we'll still attempt to start the Twilio recording; the
    // recording-status webhook upserts on the callSid key if needed.
  }

  // Recording already configured on the call (record-from-answer); nothing to
  // start here — the recording-status callback will update the row.
  if (recordViaCallCreate) {
    return;
  }

  try {
    await voiceClient.startCallRecording(callSid, getRecordingStatusCallbackUrl());
  } catch (error) {
    logger.warn('Twilio call recording could not be started', {
      callSid,
      sessionId,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    void callRecordingRepository
      .updateByCallSid(callSid, { status: 'failed' })
      .catch(() => undefined);
  }
};

const resolveOutboundGreetingMode = (initiatedBy?: string | null): VoiceGreetingMode =>
  resolveOutboundVoiceGreetingMode(initiatedBy);

const escapeXml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const shouldUseTwilioPreconnectGreeting = (greetingMode: VoiceGreetingMode): boolean =>
  greetingMode === 'static';

const buildPreconnectGreeting = (language?: string): string =>
  language === 'es'
    ? `${CARE_COMPANION_INTRO_ES} ¿Cómo se siente en este momento?`
    : CARE_COMPANION_OUTBOUND_OPENING_EN;

const normalizeLanguage = (language?: string): 'en' | 'es' =>
  language === 'es' ? 'es' : 'en';

const streamingFlagEnabled = process.env.ENABLE_VOICE_STREAMING !== 'false';
const runningOnVercel = Boolean(
  process.env.VERCEL ||
  process.env.VERCEL_URL ||
  process.env.VERCEL_ENV ||
  process.env.NEXT_PUBLIC_VERCEL_URL,
);
const wsOverrideConfigured = Boolean(process.env.VOICE_WS_URL);
const realtimeVoiceDisabledReason = !streamingFlagEnabled
  ? 'ENABLE_VOICE_STREAMING is set to false'
  : runningOnVercel && !wsOverrideConfigured
    ? 'Vercel deployments require VOICE_WS_URL pointing to a WebSocket-capable host (e.g., Railway)'
    : null;
const realtimeVoiceAvailable = !realtimeVoiceDisabledReason;

if (!realtimeVoiceAvailable && streamingFlagEnabled) {
  logger.warn('Realtime streaming requested but unavailable. Falling back to legacy TwiML.', {
    reason: realtimeVoiceDisabledReason,
    platform: runningOnVercel ? 'vercel' : 'node',
  });
} else if (realtimeVoiceAvailable && wsOverrideConfigured) {
  logger.info('Realtime voice streaming via external VOICE_WS_URL endpoint', {
    endpoint: getVoiceWebSocketEndpoint(),
  });
}

// Initialize voice client
let voiceClient: ReturnType<typeof createVoiceClient> | undefined;
let ttsClient: ReturnType<typeof createTTSClient> | undefined;

try {
  // Try to initialize TTS client (optional - falls back to Polly if fails)
  try {
    ttsClient = createTTSClient();
    logger.info('✅ Voice routes: OpenAI TTS client initialized');
  } catch (ttsError) {
    logger.warn('⚠️ Voice routes: TTS not available, will use Polly fallback', {
      error: ttsError instanceof Error ? ttsError.message : 'Unknown error',
    });
    ttsClient = undefined;
  }

  const baseUrl = getVoiceBaseUrl();
  voiceClient = createVoiceClient(ttsClient, baseUrl);
  logger.info('Voice routes initialized');
} catch (error) {
  logger.error('Failed to initialize voice client', error);
  logger.error('⚠️ Voice routes will not be available. Please check Twilio environment variables: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_FROM');
  voiceClient = undefined;
}

/**
 * POST /api/voice/inbound
 * Twilio calls this when an inbound call connects
 * Returns TwiML that starts Media Stream
 */
router.post('/inbound', requireTwilioSignature, blockPilotPatientInitiatedLiveVoice, twilioWebhookRateLimit, async (req: Request, res: Response) => {
  const { CallSid, From, To } = req.body;

  runWithLogContext({ channel: 'voice', callSid: CallSid }, () => {
    logger.info('📞 Inbound voice call', { From, To });
  });

  // Check if realtime streaming is available
  if (!realtimeVoiceAvailable) {
    runWithLogContext({ channel: 'voice', callSid: CallSid }, () => {
      // MED-7: name the branch and the config that decided it, so an inbound
      // call that silently lands on the legacy TwiML path is diagnosable from
      // logs alone rather than by re-deriving the environment by hand.
      logger.warn('Realtime streaming unavailable, redirecting to legacy TwiML system', {
        rejectionBranch: 'realtime_unavailable',
        reason: realtimeVoiceDisabledReason,
        voiceWsUrl: process.env.VOICE_WS_URL || '(not set)',
        baseUrl: getVoiceBaseUrl(),
        isVercel: runningOnVercel,
        hasWsOverride: wsOverrideConfigured,
      });
    });

    // Redirect to legacy TwiML system
    const baseUrl = getVoiceBaseUrl();
    const redirectTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Redirect>${baseUrl}/webhooks/twilio/voice-inbound</Redirect>
</Response>`;

    res.type('text/xml').send(redirectTwiml);
    return;
  }

  try {
    // Create streaming session in DB
    const session = await streamingSessionRepository.create({
      callSid: CallSid,
      direction: 'inbound',
      status: 'connecting',
    });

    await runWithVoiceCallContext({ sessionId: session.id, callSid: CallSid }, async () => {
    logger.info('Created streaming session', {
      patientId: null,
    });

    // Generate WebSocket URL (engine resolved per call; see lib/voice-engine.ts)
    const voiceEngine = resolveVoiceEngine({ sessionId: session.id });
    const streamEndpoint = voiceStreamEndpointForEngine(getVoiceWebSocketEndpoint(), voiceEngine);
    const streamUrl = `${streamEndpoint}?sessionId=${encodeURIComponent(session.id)}`;
    logger.info('Resolved voice engine for call', {
      callflowEvent: 'voice.engine.resolved',
      sessionId: session.id,
      voiceEngine,
      direction: 'inbound',
    });

    // Return TwiML that starts Media Stream (inbound uses dynamic greeting via realtime)
    const greetingMode: VoiceGreetingMode = 'dynamic';
    const streamResume = isVoiceStreamResumeEnabled();
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${buildConnectOpenTag({ enabled: streamResume, baseUrl: getVoiceBaseUrl(), sessionId: session.id })}
    <Stream url="${streamUrl}"${buildStreamStatusAttributes({ enabled: streamResume, baseUrl: getVoiceBaseUrl(), sessionId: session.id })}>
      <Parameter name="sessionId" value="${session.id}" />
      <Parameter name="greetingMode" value="${greetingMode}" />
      <Parameter name="callerPhone" value="${escapeXml(String(From || ''))}" />
      <Parameter name="direction" value="inbound" />
      <Parameter name="voiceEngine" value="${voiceEngine}" />
    </Stream>
  </Connect>
</Response>`;

    logger.info('📋 TwiML generated for Twilio', {
      streamUrl,
      baseUrl: getVoiceBaseUrl(),
      voiceWsUrl: process.env.VOICE_WS_URL || '(not set)',
      platformCheck: {
        isVercel: runningOnVercel,
        hasWsOverride: wsOverrideConfigured,
        realtimeAvailable: realtimeVoiceAvailable,
      },
    });

    if (From) {
      // 2.4 (2026-08-20): the Block 18 resolver, not a bare first-row phone
      // lookup. A number shared by several test patients used to "match" an
      // arbitrary row (this is how Nadine's inbound call became "Nadine
      // Cohen"); now a patient is attached only on an unambiguous single
      // match — 'multiple' leaves the session unattached so the resolver in
      // enrichment runs the polite fallback.
      void resolveInboundCaller(From)
        .then((resolution) => {
          if (resolution.outcome !== 'single' || !resolution.patient) {
            logger.info('Inbound caller not attached at webhook', {
              callflowEvent: 'voice.inbound.webhook_resolution',
              outcome: resolution.outcome,
              candidateCount: resolution.candidates,
            });
            return;
          }

          const patient = resolution.patient;
          return Promise.all([
            streamingSessionRepository.update(session.id, {
              patientId: patient.id,
            }),
            callRecordingRepository.updateByCallSid(CallSid, {
              patientId: patient.id,
            }),
          ]);
        })
        .catch((error) => {
          logger.warn('Failed to resolve inbound patient asynchronously', {
            from: From,
            error: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
          });
        });
    }

    // Kick off mp3 recording of the inbound call. Don't block the TwiML response;
    // Twilio will queue the request until the call is in-progress.
    void beginCallRecording({
      callSid: CallSid,
      sessionId: session.id,
      patientId: null,
    });

    res.type('text/xml').send(twiml);
    });
  } catch (error) {
    runWithLogContext({ channel: 'voice', callSid: CallSid }, () => {
      logger.error('Error handling inbound call', error);
    });

    // Return error TwiML
    const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">We're sorry, but we're experiencing technical difficulties. Please try again later.</Say>
  <Hangup/>
</Response>`;

    res.type('text/xml').send(errorTwiml);
  }
});

/**
 * POST /api/voice/outbound
 * Dashboard initiates an outbound call
 */
export async function handleOutboundCallRequest(req: Request, res: Response): Promise<void> {
  const {
    patientId,
    initiatedBy,
    callGuidance,
    phoneNumber,
    heatherEscalationMode,
    noiseReduction,
    callVariant,
    useDevPatientClock,
    devProtocolReviewStepId,
    voiceEngine,
  } = req.body as {
    patientId?: string;
    initiatedBy?: string;
    callGuidance?: string;
    phoneNumber?: string;
    heatherEscalationMode?: string;
    noiseReduction?: string;
    callVariant?: string;
    useDevPatientClock?: boolean;
    devProtocolReviewStepId?: string;
    /** Per-call engine override: 'live' | 'realtime'. Ignored in wcm-pilot. */
    voiceEngine?: string;
  };
  const voiceEngineOverride = parseVoiceEngine(voiceEngine);
  const heatherEscalationModeOverride =
    normalizeProductionEscalationMode(heatherEscalationMode);
  const noiseReductionOverride = normalizeProductionNoiseReduction(noiseReduction);
  const devPatientClockRequested = useDevPatientClock === true;
  const protocolReviewStepId =
    typeof devProtocolReviewStepId === 'string' && devProtocolReviewStepId.trim()
      ? devProtocolReviewStepId.trim()
      : undefined;
  const initiatedByResolved =
    req.user?.name?.trim() ||
    req.user?.email?.trim() ||
    (initiatedBy ? String(initiatedBy).trim() : '') ||
    'dashboard';

  const platform = process.env.RAILWAY_ENVIRONMENT
    ? 'Railway'
    : process.env.VERCEL
      ? 'Vercel'
      : 'Node';
  const useRealtimeSystem = realtimeVoiceAvailable;
  let protocolSessionId: string | undefined;

  runWithLogContext({ channel: 'voice' }, () => {
    logger.info('📞 Outbound call request', {
      patientId,
      initiatedBy: initiatedByResolved,
      hasCallGuidance: !!(callGuidance && String(callGuidance).trim()),
      hasPhoneOverride: !!(phoneNumber && String(phoneNumber).trim()),
      heatherEscalationMode: heatherEscalationModeOverride,
      noiseReduction: noiseReductionOverride,
      useDevPatientClock: devPatientClockRequested,
      platform,
      system: useRealtimeSystem ? 'Realtime WebSocket' : 'Legacy TwiML',
      voiceWsOverride: wsOverrideConfigured,
    });
  });

  try {
    // Check if voice client is initialized
    if (!voiceClient) {
      logger.error('Voice client not initialized');
      res.status(500).json({
        error: 'Voice client not initialized',
        message: 'Voice service is not available. Please check server configuration.'
      });
      return;
    }

    // Get patient
    if (!patientId) {
      res.status(400).json({ error: 'Missing patientId' });
      return;
    }
    if (heatherEscalationMode !== undefined && !heatherEscalationModeOverride) {
      res.status(400).json({
        error: 'Invalid heatherEscalationMode',
        message: 'Use triage_tool or assistant_tools.',
      });
      return;
    }
    if (noiseReduction !== undefined && !noiseReductionOverride) {
      res.status(400).json({
        error: 'Invalid noiseReduction',
        message: 'Use off, far_field, or near_field.',
      });
      return;
    }
    if (
      devPatientClockRequested &&
      !isPatientClockAllowed(req) &&
      req.user?.role !== 'admin' &&
      req.user?.role !== 'developer' &&
      req.user?.role !== 'dev' &&
      req.user?.professionalRole !== 'technical_team'
    ) {
      res.status(403).json({ error: 'Developer access required for patient time travel' });
      return;
    }
    if (protocolReviewStepId && !devPatientClockRequested) {
      res.status(400).json({
        error: 'Protocol checkpoint calls must use the developer patient clock',
      });
      return;
    }
    if (protocolReviewStepId && !useRealtimeSystem) {
      res.status(409).json({
        error: 'Protocol checkpoint provenance requires the realtime voice system',
      });
      return;
    }

    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    await refreshTrialPatientIfNeeded(patient);

    // Normalize the dial target to E.164 before spending a Twilio call. Bare
    // US numbers get a '+1'; clearly-invalid numbers are rejected here with a
    // clear message instead of failing silently inside Twilio (queued→failed).
    // Block 11: an explicit phoneNumber (Test Lab / clinician-entered) always
    // wins; otherwise dial the primary-contact caregiver when one is designated.
    const resolvedDial = phoneNumber ? null : await resolveOutboundDialTarget(patient);
    const dialTargetRaw = String(phoneNumber || resolvedDial?.phone || patient.phone || '').trim();
    const phoneResult = normalizePatientPhoneNumber(dialTargetRaw);
    if (!phoneResult.ok) {
      runWithLogContext({ channel: 'voice' }, () => {
        logger.warn('Refusing outbound call: invalid patient phone number', {
          patientId: patient.id,
          dialTargetRaw,
          reason: phoneResult.reason,
        });
      });
      res.status(400).json({
        error: 'Invalid phone number',
        message: phoneResult.reason,
      });
      return;
    }
    const dialTo = phoneResult.e164;

    // Global outreach hold (Admin → "Stop all calls & texts"). The Test Lab's
    // manual outbound route used to place a call straight through an active
    // hold; it is an automated Heather call like any other, so it stops too.
    if (await isOutreachOnHold()) {
      runWithLogContext({ channel: 'voice' }, () => {
        logger.warn('Refusing outbound call: global outreach hold is active', {
          patientId: patient.id,
        });
      });
      res.status(409).json({
        error: 'Outreach hold active',
        message:
          'All calls and texts are stopped (Admin → Protocol controls). Resume outreach before placing a call.',
      });
      return;
    }

    // The contact hook (an admin stopped outreach for this patient). `dialTo`
    // is the number actually dialed, so an explicit phoneNumber override is
    // checked exactly like a resolved target.
    const demoGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: dialTo,
    });
    if (!demoGuard.allowed) {
      runWithLogContext({ channel: 'voice' }, () => {
        logger.warn('Refusing outbound call: contact policy', {
          patientId: patient.id,
          reason: demoGuard.reason,
          hasPhoneOverride: !!phoneNumber,
        });
      });
      const refusal = contactRefusalResponse(demoGuard.reason);
      res.status(refusal.status).json(refusal.body);
      return;
    }

    const baseUrl = getVoiceBaseUrl();
    if (!isPublicBaseUrl(baseUrl) && !process.env.LOCAL_TUNNEL_URL?.trim()) {
      res.status(400).json({
        error:
          'Outbound phone calls need a public callback URL in local dev. Start the stack with `npm run dev:call` and try again.',
      });
      return;
    }

    // Empty env: no org lookup, and makeCall still sets async AMD.
    const amdPatient = await amdSkipPatientFor(patient);

    if (useRealtimeSystem) {
      // Use Realtime WebSocket system (Railway only)
      // Create streaming session
      const session = await streamingSessionRepository.create({
        patientId: patient.id,
        direction: 'outbound',
        status: 'connecting',
        // Block 11: only a caregiver when we resolved one (an explicit
        // phoneNumber override is treated as the patient's own line).
        contactedRole: resolvedDial?.role ?? 'patient',
        contactedTargetId: resolvedDial?.caregiver?.targetId ?? null,
      });
      if (protocolReviewStepId) {
        protocolSessionId = session.id;
        // Establish provenance before Twilio is dialed. Callback and ordinary
        // dashboard calls omit this explicit step ID and therefore can never
        // become the checkpoint session later via time-window matching.
        await devPatientTestingRepository.attachProtocolReviewSession(
          patient.id,
          protocolReviewStepId,
          session.id
        );
      }

      await runWithVoiceCallContext({ sessionId: session.id }, async () => {
      logger.info('Using Realtime WebSocket system for ultra-low latency');

      logger.info('Created streaming session', {
        patientId,
      });

      // Generate TwiML URL that will start Media Stream
      const qp = new URLSearchParams({ sessionId: session.id });
      const guidanceStr = callGuidance ? String(callGuidance).trim() : '';
      const callVariantStr = callVariant ? String(callVariant).trim().slice(0, 40) : '';
      const initiatedByStr = initiatedByResolved;
      qp.set('language', normalizeLanguage(patient.language ?? undefined));
      if (guidanceStr) qp.set('callGuidance', guidanceStr.slice(0, 2000));
      if (initiatedByStr) qp.set('initiatedBy', initiatedByStr.slice(0, 100));
      if (callVariantStr) qp.set('callVariant', callVariantStr);
      if (devPatientClockRequested) qp.set('useDevPatientClock', 'true');
      if (heatherEscalationModeOverride) {
        qp.set('heatherEscalationMode', heatherEscalationModeOverride);
      }
      if (noiseReductionOverride) {
        qp.set('noiseReduction', noiseReductionOverride);
      }
      if (voiceEngineOverride) qp.set('voiceEngine', voiceEngineOverride);
      const twimlUrl = `${baseUrl}/api/voice/outbound-twiml?${qp.toString()}`;
      const statusCallbackUrl = `${baseUrl}/webhooks/twilio/outbound-call-status`;

      logger.info('Attempting Twilio call with Realtime system', {
        patientPhone: dialTo,
        twimlUrl,
        statusCallbackUrl,
      });

      const call = await voiceClient.makeCall(
        dialTo,
        twimlUrl,
        statusCallbackUrl,
        getRecordingStatusCallbackUrl(),
        undefined,
        amdPatient,
      );

      // Update session with call SID
      await streamingSessionRepository.update(session.id, {
        callSid: call.sid,
        status: 'connecting',
      });

      // Recording is enabled on the call itself (record-from-answer), so just
      // insert the pending row; Twilio fires the recording-status callback when
      // the mp3 is ready. (Avoids the early recordings.create "not in-progress"
      // failure that left every outbound recording marked failed.)
      void beginCallRecording({
        callSid: call.sid,
        sessionId: session.id,
        patientId: patient.id,
        recordViaCallCreate: true,
      });

      logger.info('✅ Outbound call initiated with Realtime system', {
        callSid: call.sid,
        expectedLatency: '<1 second',
      });

      const callDistinctId = req.user?.id || initiatedByResolved;
      posthog.capture({
        distinctId: callDistinctId,
        event: 'outbound_call_initiated',
        properties: {
          patient_id: patientId,
          session_id: session.id,
          call_sid: call.sid,
          system: 'realtime',
          has_call_guidance: !!(callGuidance && String(callGuidance).trim()),
          language: patient.language,
          heather_escalation_mode: heatherEscalationModeOverride,
          noise_reduction: noiseReductionOverride,
        },
      });

      res.json({
        sessionId: session.id,
        callSid: call.sid,
        status: 'connecting',
        system: 'realtime',
        heatherEscalationMode: heatherEscalationModeOverride,
        noiseReduction: noiseReductionOverride,
      });
      });
    } else {
      // Use legacy TwiML system (Vercel fallback)
      logger.info('Using legacy TwiML system (fallback)', {
        reason: realtimeVoiceDisabledReason || 'Legacy mode forced',
      });

      const webhookUrl = `${baseUrl}/webhooks/twilio/outbound-call-connected?patientId=${patientId}`;
      const statusCallbackUrl = `${baseUrl}/webhooks/twilio/outbound-call-status`;

      logger.info('Attempting Twilio call with legacy TwiML', {
        patientPhone: dialTo,
        webhookUrl,
        statusCallbackUrl,
      });

      const call = await voiceClient.makeCall(dialTo, webhookUrl, statusCallbackUrl, undefined, undefined, amdPatient);

      // Create call record in database (for compatibility with existing system)
      const callRecord = await callRecordRepository.create({
        patientId: patient.id,
        twilioCallSid: call.sid,
        initiatedBy: initiatedByResolved,
        callStatus: 'queued',
        createdAt: new Date(),
        userId: req.user?.id,
      });

      logger.info('✅ Outbound call initiated with legacy TwiML', {
        callSid: call.sid,
        callRecordId: callRecord.id,
        expectedLatency: '2-4 seconds',
      });

      const legacyCallDistinctId = req.user?.id || initiatedByResolved;
      posthog.capture({
        distinctId: legacyCallDistinctId,
        event: 'outbound_call_initiated',
        properties: {
          patient_id: patientId,
          call_sid: call.sid,
          system: 'legacy',
          has_call_guidance: false,
          language: patient.language,
        },
      });

      res.json({
        callSid: call.sid,
        status: 'initiated',
        callRecordId: callRecord.id,
        system: 'legacy',
      });
    }
  } catch (error) {
    if (protocolSessionId) {
      try {
        await streamingSessionRepository.update(protocolSessionId, {
          status: 'failed',
          endedAt: new Date(),
          endReason: 'provider_failure',
          endDetail: error instanceof Error ? error.message : 'Outbound call initialization failed',
        });
      } catch (sessionError) {
        logger.error('Failed to mark protocol call session terminal after dial initialization error', sessionError, {
          sessionId: protocolSessionId,
        });
      }
    }
    const errorMessage = process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined;
    const errorDetails = error instanceof Error ? {
      name: error.name,
      message: error.message,
      stack: error.stack?.split('\n').slice(0, 3).join('\n'), // First 3 lines of stack
    } : { error: String(error) };

    logger.error('Error initiating outbound call', error, {
      patientId,
      errorDetails,
    });

    res.status(500).json({
      error: 'Failed to initiate call',
      message: errorMessage,
      details: errorDetails,
    });
  }
}

/**
 * Security review 2026-11-16: these routes started calls, ended live calls and
 * returned session and patient ids with no login. They now need a signed-in
 * care-team user (requireClinicalStaff's roles, plus the developer roles the
 * Patient Test Lab uses) and a patient inside that user's organizations.
 */
const requireVoiceStaff = requireCareTeamOrDeveloper;

/** 404 (not 403) for a patient outside the caller's organizations, like routes/patients.ts. */
async function patientIdInScope(req: Request, patientId: string | null | undefined): Promise<boolean> {
  if (!patientId) return true;
  const patient = await patientRepository.findById(patientId);
  return !patient || patientVisibleInScope(req, patient);
}

/**
 * Clinical Studio reuses handleOutboundCallRequest behind its own studio-only
 * checks, so the org check lives on the staff routes, not in the handler.
 */
export async function requireOutboundPatientInScope(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const patientId = typeof req.body?.patientId === 'string' ? req.body.patientId : undefined;
    if (!(await patientIdInScope(req, patientId))) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    next();
  } catch (error) {
    logger.error('Outbound call scope check failed', error);
    res.status(500).json({ error: 'Failed to start call' });
  }
}

router.post(
  '/outbound',
  requirePilotWorkforceAuth,
  requireAuth,
  requireVoiceStaff,
  publicApiRateLimit,
  requireOutboundPatientInScope,
  handleOutboundCallRequest
);

/**
 * GET/POST /api/voice/outbound-twiml
 * Returns TwiML for outbound call that starts Media Stream
 * Handles both GET and POST (Twilio can use either)
 */
const handleOutboundTwiml = async (req: Request, res: Response) => {
  // sessionId can be in query (GET) or body (POST)
  const sessionId = (req.query.sessionId || req.body.sessionId) as string;
  const callGuidance = (req.query.callGuidance || req.body.callGuidance) as string | undefined;
  const callVariant = (req.query.callVariant || req.body.callVariant) as string | undefined;
  const useDevPatientClock =
    (req.query.useDevPatientClock || req.body.useDevPatientClock) === 'true' ||
    req.body.useDevPatientClock === true;
  const initiatedBy = (req.query.initiatedBy || req.body.initiatedBy) as string | undefined;
  const heatherEscalationModeRaw = (
    req.query.heatherEscalationMode || req.body.heatherEscalationMode
  ) as string | undefined;
  const heatherEscalationMode = normalizeProductionEscalationMode(heatherEscalationModeRaw);
  const noiseReductionRaw = (req.query.noiseReduction || req.body.noiseReduction) as
    | string
    | undefined;
  const noiseReduction = normalizeProductionNoiseReduction(noiseReductionRaw);
  const language = normalizeLanguage((req.query.language || req.body.language) as string | undefined);
  const voiceEngineRaw = (req.query.voiceEngine || req.body.voiceEngine) as string | undefined;

  if (!sessionId || typeof sessionId !== 'string') {
    runWithLogContext({ channel: 'voice' }, () => {
      logger.error('Missing sessionId parameter', {
        query: req.query,
        body: req.body,
      });
    });
    res.status(400).send('Missing sessionId parameter');
    return;
  }

  try {
    await runWithVoiceCallContext({ sessionId }, async () => {
  logger.info('📞 Outbound TwiML request received', {
    method: req.method,
    query: req.query,
    body: req.body,
    url: req.url,
    path: req.path,
  });

  logger.info('Looking up session in database');

    // Verify session exists
    const session = await streamingSessionRepository.findById(sessionId);

    if (!session) {
      logger.error('❌ Session not found in database', {
        message: 'Session was created but not found when Twilio called back'
      });
      res.status(404).send('Session not found');
      return;
    }

    logger.info('✅ Session found', { status: session.status });

    // Nurse line (FEATURE_NURSE_LIVE_CALLS): a patient with "Nurse takes the
    // calls" hears a short intro and waits on hold while the nurses ring. The
    // hold ends back here with nurseLine=fallback when no nurse joined in time.
    // Switch off: startNurseLine returns null before any lookup (byte-identical).
    const nurseFallback =
      String(req.query.nurseLine || req.body?.nurseLine || '') === 'fallback';
    if (!nurseFallback) {
      const holdTwiml = await startNurseLine({
        sessionId,
        patientId: session.patientId,
        patientCallSid: String(req.body?.CallSid || req.query.CallSid || '') || null,
        callVariant,
        originalUrl: req.originalUrl,
      });
      if (holdTwiml) {
        res.type('text/xml').send(holdTwiml);
        return;
      }
    }

    // Generate WebSocket URL. The engine is chosen here, once per call, and
    // carried in the stream PATH (see lib/voice-engine.ts).
    const voiceEngine = resolveVoiceEngine({ perSessionOverride: voiceEngineRaw, sessionId });
    const streamEndpoint = voiceStreamEndpointForEngine(getVoiceWebSocketEndpoint(), voiceEngine);
    const streamUrl = `${streamEndpoint}?sessionId=${encodeURIComponent(sessionId)}`;
    logger.info('Resolved voice engine for call', {
      callflowEvent: 'voice.engine.resolved',
      sessionId,
      voiceEngine,
      direction: 'outbound',
    });

    // Return TwiML that starts Media Stream
    const paramsXml: string[] = [`      <Parameter name="sessionId" value="${escapeXml(sessionId)}" />`];
    paramsXml.push(`      <Parameter name="voiceEngine" value="${voiceEngine}" />`);
    const guidanceStr = callGuidance ? String(callGuidance).trim() : '';
    const initiatedByStr = initiatedBy ? String(initiatedBy).trim() : '';
    // Scheduled/system callbacks open with `dynamic` (Heather speaks first) so the
    // call doesn't dead-air waiting on a patient who expected us to talk first.
    // After a nurse-line hold the patient is already listening: Heather speaks first.
    const greetingMode = nurseFallback ? 'dynamic' : resolveOutboundGreetingMode(initiatedByStr || undefined);
    const includeTwilioGreeting = !nurseFallback && shouldUseTwilioPreconnectGreeting(greetingMode);
    paramsXml.push(`      <Parameter name="greetingMode" value="${greetingMode}" />`);
    logger.info('Resolved outbound greeting mode', {
      callflowEvent: 'voice.outbound.greeting_mode',
      sessionId,
      initiatedBy: initiatedByStr || '(none)',
      greetingMode,
      systemInitiatedCallback: greetingMode === 'dynamic',
    });
    if (initiatedByStr) paramsXml.push(`      <Parameter name="initiatedBy" value="${escapeXml(initiatedByStr.slice(0, 100))}" />`);
    if (guidanceStr) paramsXml.push(`      <Parameter name="callGuidance" value="${escapeXml(guidanceStr.slice(0, 2000))}" />`);
    const callVariantStr = callVariant ? String(callVariant).trim() : '';
    if (callVariantStr) paramsXml.push(`      <Parameter name="callVariant" value="${escapeXml(callVariantStr.slice(0, 40))}" />`);
    if (useDevPatientClock) {
      paramsXml.push('      <Parameter name="useDevPatientClock" value="true" />');
    }
    paramsXml.push(`      <Parameter name="direction" value="outbound" />`);
    if (nurseFallback) paramsXml.push('      <Parameter name="nurseFallback" value="true" />');
    if (heatherEscalationMode) {
      paramsXml.push(
        `      <Parameter name="heatherEscalationMode" value="${heatherEscalationMode}" />`
      );
    }
    if (noiseReduction) {
      paramsXml.push(`      <Parameter name="noiseReduction" value="${noiseReduction}" />`);
    }

    let preconnectGreetingXml = '';
    if (includeTwilioGreeting) {
      preconnectGreetingXml = `  <Say voice="Polly.Joanna">${escapeXml(buildPreconnectGreeting(language))}</Say>\n`;
    }

    const streamResume = isVoiceStreamResumeEnabled();
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
${preconnectGreetingXml}  ${buildConnectOpenTag({ enabled: streamResume, baseUrl: getVoiceBaseUrl(), sessionId })}
    <Stream url="${streamUrl}"${buildStreamStatusAttributes({ enabled: streamResume, baseUrl: getVoiceBaseUrl(), sessionId })}>
${paramsXml.join('\n')}
    </Stream>
  </Connect>
</Response>`;

    logger.info('✅ Returning TwiML', {
      streamUrl,
      greetingMode,
      heatherEscalationMode,
      noiseReduction,
      includeTwilioGreeting,
      baseUrl: getVoiceBaseUrl(),
      voiceWsUrl: process.env.VOICE_WS_URL || '(not set)',
    });
    res.type('text/xml').send(twiml);
    });
  } catch (error) {
    await runWithVoiceCallContext({ sessionId }, () => {
      logger.error('Error generating outbound TwiML', error);
    });

    const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">We're sorry, but we're experiencing technical difficulties.</Say>
  <Hangup/>
</Response>`;

    res.type('text/xml').send(errorTwiml);
  }
};

// Register both GET and POST handlers
router.get('/outbound-twiml', requireTwilioSignature, twilioWebhookRateLimit, handleOutboundTwiml);
router.post('/outbound-twiml', requireTwilioSignature, twilioWebhookRateLimit, handleOutboundTwiml);

/**
 * FEATURE_VOICE_STREAM_RESUME: Twilio's `<Connect action>` request, sent when
 * a media stream ends. Resume the same live session on a fresh stream when the
 * stream broke; hang up when we ended it on purpose. Never throws: any failure
 * answers <Hangup/>, which is what a bare <Connect> did before the flag.
 */
export const handleStreamEnded = async (req: Request, res: Response): Promise<void> => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
  const attemptRaw = parseInt(typeof req.query.attempt === 'string' ? req.query.attempt : '0', 10);
  const attempt = Number.isFinite(attemptRaw) && attemptRaw >= 0 ? attemptRaw : 0;
  const callStatus = typeof req.body?.CallStatus === 'string' ? req.body.CallStatus : undefined;
  const callSid = typeof req.body?.CallSid === 'string' ? req.body.CallSid : undefined;
  let twiml = buildStreamEndedTwiml(
    { action: 'hangup', reason: 'error' },
    { baseUrl: getVoiceBaseUrl(), streamEndpoint: '', sessionId, attempt }
  );
  try {
    const decision = decideStreamEnded({
      enabled: isVoiceStreamResumeEnabled(),
      entry: sessionId ? voiceStreamRegistry.get(sessionId) : undefined,
      callStatus,
      attempt,
    });
    await runWithVoiceCallContext({ sessionId: sessionId || 'unknown', callSid }, async () => {
      const log = decision.action === 'resume' ? logger.warn.bind(logger) : logger.info.bind(logger);
      log('Twilio media stream ended; deciding whether to resume', {
        callflowEvent: 'voice.stream.ended_decision',
        action: decision.action,
        reason: decision.reason,
        attempt,
        callStatus,
      });
    });
    twiml = buildStreamEndedTwiml(decision, {
      baseUrl: getVoiceBaseUrl(),
      streamEndpoint: getVoiceWebSocketEndpoint(),
      sessionId,
      attempt,
    });
  } catch (error) {
    logger.error('Stream-ended decision failed; hanging up', error, { sessionId, callSid });
  }
  res.type('text/xml').send(twiml);
};

router.post('/stream-ended', requireTwilioSignature, twilioWebhookRateLimit, handleStreamEnded);

/**
 * GET /api/voice/session/:id
 * Get session status and metrics
 */
router.get('/session/:id', hidePilotPrivilegedDiagnostics, requireAuth, requireVoiceStaff, publicApiRateLimit, async (req: Request, res: Response) => {
  const { id } = req.params;

  try {
    const session = await streamingSessionRepository.findById(id);
    if (!session || !(await patientIdInScope(req, session.patientId))) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const metrics = await streamingSessionRepository.getTurnMetrics(id);
    const avgLatencies = await streamingSessionRepository.getAverageLatencies(id);

    let recording: {
      id: string;
      status: string;
      url: string | null;
      durationSec: number | null;
      sizeBytes: number | null;
    } | null = null;
    try {
      const recordingRow = await callRecordingRepository.findBySessionId(id);
      if (recordingRow) {
        recording = {
          id: recordingRow.id,
          status: recordingRow.status,
          // Never expose the storage URL. Dashboard clients obtain audio via
          // the authenticated playback proxy after loading recording metadata.
          url: null,
          durationSec: recordingRow.durationSec ?? null,
          sizeBytes: recordingRow.sizeBytes ?? null,
        };
      }
    } catch (recordingError) {
      logger.warn('Failed to load call recording for session', {
        sessionId: id,
        error:
          recordingError instanceof Error
            ? recordingError.message
            : 'Unknown error',
      });
    }

    res.json({
      session,
      metrics,
      averages: avgLatencies,
      recording,
    });
  } catch (error) {
    logger.error('Error fetching session', error, { id });
    res.status(500).json({
      error: 'Failed to fetch session',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * POST /api/voice/session/:id/end
 *
 * Let a clinician end a call from the dashboard. Guarded like /outbound —
 * hanging a call up is as consequential as placing one.
 *
 * Two things have to happen and they are independent: the Twilio leg has to be
 * hung up, and the session row has to be closed. A stranded row usually has no
 * live leg behind it at all (that is why it stranded), so a Twilio failure must
 * not stop the row from closing — otherwise the stuck spinner outlives the fix.
 */
router.post(
  '/session/:id/end',
  requirePilotWorkforceAuth,
  requireAuth,
  requireVoiceStaff,
  publicApiRateLimit,
  async (req: Request, res: Response) => {
    const { id } = req.params;

    try {
      const session = await streamingSessionRepository.findById(id);
      if (!session || !(await patientIdInScope(req, session.patientId))) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const alreadyClosed = Boolean(session.endedAt) ||
        !['connecting', 'active'].includes(session.status);

      let twilioEnded = false;
      let twilioError: string | null = null;
      if (session.callSid && !alreadyClosed && voiceClient) {
        try {
          await voiceClient.endCall(session.callSid);
          twilioEnded = true;
        } catch (error) {
          twilioError = error instanceof Error ? error.message : 'Unknown error';
          logger.error('Failed to end Twilio call for session', error, {
            sessionId: id,
            callSid: session.callSid,
          });
        }
      }

      const ended = await streamingSessionRepository.endSessionByClinician(id);

      logger.info('Clinician ended call session', {
        channel: 'voice',
        sessionId: id,
        callSid: session.callSid ?? null,
        previousStatus: session.status,
        alreadyClosed,
        twilioEnded,
        closedRow: Boolean(ended),
      });

      res.json({
        success: true,
        sessionId: id,
        // False when the session had already finished on its own — the client
        // should still refresh, the call is simply over already.
        endedNow: Boolean(ended),
        twilioEnded,
        twilioError,
        status: ended?.status ?? session.status,
      });
    } catch (error) {
      logger.error('Error ending session', error, { id });
      res.status(500).json({
        error: 'Failed to end session',
        message:
          process.env.NODE_ENV !== 'production'
            ? error instanceof Error
              ? error.message
              : 'Unknown error'
            : undefined,
      });
    }
  }
);

/**
 * GET /api/voice/lab/calls
 * Voice Lab: recent calls enriched with their pipeline, latency
 * averages, and whether a post-call eval ran — plus an A/B rollup by pipeline.
 * Powers the internal /voice-lab test page.
 */
router.get('/lab/calls', hidePilotPrivilegedDiagnostics, requireAuth, requireAdmin, publicApiRateLimit, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(100, parseInt(req.query.limit as string) || 25);
    const sessions = await streamingSessionRepository.findRecent(limit);

    // One eval-run lookup keyed by sessionId (post-call evals stamp
    // metadata.sessionId). findAllRuns is bounded; we just index what's there.
    const { evalRepository } = await import(
      '../../../../packages/storage/src/repositories/eval-repository'
    );
    const recentRuns = await evalRepository.findAllRuns(200);
    const evalBySession = new Map<string, { runId: string; averageScore: string | null; status: string }>();
    for (const run of recentRuns) {
      const sid = (run.metadata as any)?.sessionId;
      if (typeof sid === 'string' && !evalBySession.has(sid)) {
        evalBySession.set(sid, {
          runId: run.id,
          averageScore: run.averageScore ?? null,
          status: run.status,
        });
      }
    }

    const calls = await Promise.all(
      sessions.map(async (s) => {
        const averages = await streamingSessionRepository.getAverageLatencies(s.id);
        const metrics = await streamingSessionRepository.getTurnMetrics(s.id);
        // Pipeline is recorded on each turn_metrics row; fall back to the most
        // common across turns (a call runs entirely on one pipeline).
        const pipeline =
          metrics.find((m) => m.voicePipeline)?.voicePipeline ?? 'realtime';
        const evalRun = evalBySession.get(s.id) ?? null;
        return {
          sessionId: s.id,
          callSid: s.callSid ?? null,
          patientId: s.patientId ?? null,
          direction: s.direction,
          status: s.status,
          startedAt: s.startedAt,
          endedAt: s.endedAt ?? null,
          pipeline,
          turns: averages.totalTurns,
          bargeInCount: averages.bargeInCount,
          avgFinalToFirstTokenMs: averages.avgFinalToFirstToken,
          avgFirstTokenToAudioMs: averages.avgFirstTokenToAudio,
          avgMicToPartialMs: averages.avgMicToPartial,
          evalRan: !!evalRun,
          evalScore: evalRun?.averageScore ?? null,
          evalRunId: evalRun?.runId ?? null,
          // Surface the run status so the dashboard can distinguish a completed
          // eval from one still running or that failed mid-run, instead of
          // collapsing every non-completed state to "—".
          evalStatus: evalRun?.status ?? null,
        };
      })
    );

    // A/B rollup: average the per-call latencies within each pipeline.
    const rollup = (pipe: VoicePipeline) => {
      const subset = calls.filter((c) => c.pipeline === pipe && c.turns > 0);
      const avg = (sel: (c: (typeof calls)[number]) => number | null) => {
        const vals = subset.map(sel).filter((v): v is number => v != null);
        return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
      };
      return {
        calls: subset.length,
        avgFinalToFirstTokenMs: avg((c) => c.avgFinalToFirstTokenMs),
        avgFirstTokenToAudioMs: avg((c) => c.avgFirstTokenToAudioMs),
        avgMicToPartialMs: avg((c) => c.avgMicToPartialMs),
      };
    };

    res.json({
      calls,
      byPipeline: {
        'realtime-auto': rollup('realtime-auto'),
        realtime: rollup('realtime'),
      },
      activePipelineDefault: resolveVoicePipeline(),
    });
  } catch (error) {
    logger.error('Error fetching voice lab calls', error);
    res.status(500).json({ error: 'Failed to fetch voice lab calls' });
  }
});

/**
 * GET /api/voice/patient/:patientId/sessions
 * Get recent sessions for a patient
 */
router.get('/patient/:patientId/sessions', hidePilotPrivilegedDiagnostics, requireAuth, requireVoiceStaff, publicApiRateLimit, async (req: Request, res: Response) => {
  const { patientId } = req.params;
  const limit = parseInt(req.query.limit as string) || 10;

  try {
    if (!(await patientIdInScope(req, patientId))) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const sessions = await streamingSessionRepository.findByPatientId(
      patientId,
      limit
    );

    res.json({ sessions });
  } catch (error) {
    logger.error('Error fetching patient sessions', error, { patientId });
    res.status(500).json({
      error: 'Failed to fetch sessions',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * GET /api/voice/metrics
 * Get current latency metrics (p50/p90/p99)
 */
router.get('/metrics', hidePilotPrivilegedDiagnostics, requireAuth, requireAdmin, publicApiRateLimit, (_req: Request, res: Response) => {
  try {
    const summary = globalMetrics.getSummary();
    const health = globalMetrics.getHealthStatus();

    res.json({
      metrics: summary,
      health,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Error fetching metrics', error);
    res.status(500).json({
      error: 'Failed to fetch metrics',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * POST /api/voice/metrics/reset
 * Reset metrics (dev/testing only)
 */
router.post('/metrics/reset', hidePilotPrivilegedDiagnostics, requireAuth, requireAdmin, publicApiRateLimit, (_req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    res.status(403).json({ error: 'Not allowed in production' });
    return;
  }

  try {
    globalMetrics.reset();
    res.json({ message: 'Metrics reset successfully' });
  } catch (error) {
    logger.error('Error resetting metrics', error);
    res.status(500).json({
      error: 'Failed to reset metrics',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * GET /api/voice/websocket-info
 * Returns WebSocket configuration for debugging
 */
router.get('/websocket-info', hidePilotPrivilegedDiagnostics, requireAuth, requireAdmin, publicApiRateLimit, (_req: Request, res: Response) => {
  const twilioVoiceConfig = resolveRealtimeVoiceConfig('twilio', 'en');
  res.json({
    realtimeVoiceAvailable,
    realtimeVoiceDisabledReason,
    platform: runningOnVercel ? 'vercel' : 'railway/node',
    wsEndpoint: realtimeVoiceAvailable ? getVoiceWebSocketEndpoint() : null,
    realtimeVoiceProvider: twilioVoiceConfig.provider,
    config: {
      ENABLE_VOICE_STREAMING: process.env.ENABLE_VOICE_STREAMING,
      BASE_URL: process.env.BASE_URL,
      VOICE_WS_URL: process.env.VOICE_WS_URL || '(not set)',
      REALTIME_VOICE_PROVIDER: process.env.REALTIME_VOICE_PROVIDER || 'openai',
      REALTIME_OPENAI_VOICE: process.env.REALTIME_OPENAI_VOICE || 'marin',
      VOICE_PIPELINE: process.env.VOICE_PIPELINE || 'realtime-auto',
      VOICE_PRECONNECT_GREETING: process.env.VOICE_PRECONNECT_GREETING || 'false',
      CARTESIA_API_KEY_PRESENT: !!getCartesiaApiKey(),
      CARTIA_API_KEY_PRESENT: !!process.env.CARTIA_API_KEY?.trim(),
      CARTSIA_API_KEY_PRESENT: !!process.env.CARTSIA_API_KEY?.trim(),
      CARTESIA_VOICE_ID: process.env.CARTESIA_VOICE_ID || '(not set)',
      VERCEL: !!process.env.VERCEL,
      VERCEL_URL: process.env.VERCEL_URL || '(not set)',
      VERCEL_ENV: process.env.VERCEL_ENV || '(not set)',
    },
  });
});

/**
 * POST /api/voice/fallback
 * Fallback mode using TwiML with <Gather bargeIn="true">
 * Used when streaming is unavailable or fails
 */
router.post('/fallback', requireTwilioSignature, twilioWebhookRateLimit, async (req: Request, res: Response) => {
  const { CallSid, From, SpeechResult } = req.body;

  logger.info('📞 Fallback mode call', { CallSid, From, hasSpeech: !!SpeechResult });

  try {
    // Find patient
    const patient = await patientRepository.findByPhone(From);
    const isSpanish = patient?.language?.toLowerCase?.() === 'es';

    // Build base prompt (match patient language)
    const basePrompt = HFPromptBuilder.build({
      language: isSpanish ? 'es' : 'en',
      channel: 'voice',
      includeTools: false,
    });
    const systemPrompt = buildSystemPromptWithEscalations(basePrompt);

    // If no speech yet, send initial greeting
    if (!SpeechResult) {
      const greeting =
        isSpanish
          ? `${CARE_COMPANION_INTRO_ES} ¿Cómo te sientes ahora mismo?`
          : `${CARE_COMPANION_INTRO_EN} How are you feeling right now?`;

      const baseUrl = getVoiceBaseUrl();
      const actionUrl = `${baseUrl}/api/voice/fallback?CallSid=${CallSid}`;

      const twiml = twimlFallback.generateInterruptiblePrompt(greeting, actionUrl);
      res.type('text/xml').send(twiml);
      return;
    }

    // Process speech with OpenAI (non-streaming)
    const openaiClient = createOpenAIClient();
    const response = await openaiClient.chat({
      feature: 'voice_fallback_reply',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: SpeechResult },
      ],
      temperature: 0.8,
      maxTokens: 150, // Keep responses concise
    });

    const aiText = enforcePatientResponseGuardrails({
      response:
        (typeof response.message.content === 'string' ? response.message.content : '') ||
        "I'm sorry, I didn't catch that. Could you say that again?",
      language: isSpanish ? 'es' : 'en',
      userMessage: SpeechResult,
    }).response;

    // Generate interruptible TwiML
    const baseUrl = getVoiceBaseUrl();
    const actionUrl = `${baseUrl}/api/voice/fallback?CallSid=${CallSid}`;

    const twiml = twimlFallback.generateInterruptiblePrompt(aiText, actionUrl);

    logger.info('Fallback response generated', {
      CallSid,
      responseLength: aiText.length,
    });

    res.type('text/xml').send(twiml);
  } catch (error) {
    logger.error('Error in fallback mode', error, { CallSid });

    const errorTwiml = twimlFallback.generateErrorTwiML();
    res.type('text/xml').send(errorTwiml);
  }
});

/**
 * POST /api/voice/fallback/end
 * End fallback call
 */
router.post('/fallback/end', requireTwilioSignature, twilioWebhookRateLimit, (_req: Request, res: Response) => {
  const twiml = twimlFallback.generateSayTwiML(
    'Thank you for calling. Take care and feel better soon. Goodbye!'
  );
  res.type('text/xml').send(twiml);
});

/**
 * POST /api/voice/verification-call
 * Test endpoint: create demo patient with phone + name, then send a fixed ED follow-up SMS.
 * Uses the same body as the ED Day-1 pilot text, without reseeding presets.
 */
// Security review 2026-11-16: texted any number for anyone (even in wcm-pilot); staff only now.
router.post('/verification-call', requireAuth, requireVoiceStaff, publicApiRateLimit, async (req: Request, res: Response) => {
  const { phone, firstName, lastName } = req.body;

  if (!phone || typeof phone !== 'string') {
    return res.status(400).json({ error: 'Phone number is required' });
  }

  if (!firstName && !lastName) {
    return res.status(400).json({ error: 'At least a first or last name is required' });
  }

  try {
    // Normalize phone
    const phoneResult = normalizePatientPhoneNumber(phone);
    if (!phoneResult.ok) {
      return res.status(400).json({
        error: 'Invalid phone number',
        message: phoneResult.reason,
      });
    }

    // Import ensureDemoPatient to create/get patient
    const { ensureDemoPatient } = await import('../../../../packages/storage/src/trial-patient');

    // Create or get demo patient with this phone
    const demoResult = await ensureDemoPatient({
      firstName: firstName?.trim() || 'Patient',
      lastName: lastName?.trim() || 'Test',
      phone: phoneResult.e164,
    });

    const patientId = demoResult.patient.id;

    // Get the patient to confirm
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      return res.status(404).json({ error: 'Patient not found after creation' });
    }

    // Check outreach hold
    if (await isOutreachOnHold()) {
      return res.status(409).json({
        error: 'Outreach hold active',
        message: 'All calls and texts are stopped (Admin controls). Resume outreach before placing a call.',
      });
    }

    const demoGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: phoneResult.e164,
    });
    if (!demoGuard.allowed) {
      const refusal = contactRefusalResponse(demoGuard.reason);
      return res.status(refusal.status).json(refusal.body);
    }

    let smsStatus: 'sent' | 'failed' | 'skipped' = 'sent';
    try {
      const smsClient = createSMSClient();
      await smsClient.sendSMSWithRetry({
        to: phoneResult.e164,
        body: ED_PILOT_DAY1_SMS,
      });
    } catch (smsError) {
      const message = smsError instanceof Error ? smsError.message : 'Unknown SMS error';
      if (/twilio|accountsid|auth token|from number|not configured/i.test(message)) {
        smsStatus = 'skipped';
      } else {
        smsStatus = 'failed';
      }
    }

    logger.info('✅ Verification ED follow-up SMS attempted', {
      status: smsStatus,
      patientId,
      phone: phoneResult.e164,
      name: `${firstName} ${lastName}`,
    });

    return res.json({
      patientId,
      deliveryStatus: smsStatus,
      status: 'text_sent',
      message: 'ED follow-up text send attempted.',
    });
  } catch (error) {
    logger.error('Error sending verification ED follow-up text', error);
    return res.status(500).json({
      error: 'Failed to send ED follow-up text',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

export default router;
