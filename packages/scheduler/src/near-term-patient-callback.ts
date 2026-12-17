/**
 * In-process scheduling for patient-requested callbacks within ~1 hour when
 * no protocol touchpoint exists. Protocol cron handles longer / protocol-backed
 * callbacks via scheduled touchpoints.
 */

import { createLogger } from '../../common/src/logger';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import {
  assertAutomatedContactAllowed,
  resolveOutboundDialTarget,
} from '../../storage/src/lib/outbound-dial-target';
import { isOutreachOnHold } from '../../storage/src/lib/outreach-hold';
import { createVoiceClient } from '../../transport/src/voice-client';
import { amdSkipPatientFor } from '../../storage/src/lib/amd-skip-patient';

const logger = createLogger('near-term-patient-callback');

/** Max delay we schedule via setTimeout (cron covers protocol touchpoints). */
export const NEAR_TERM_CALLBACK_MAX_MS = 60 * 60 * 1000;

const pendingTimers = new Map<string, NodeJS.Timeout>();

export function cancelNearTermOutboundCall(patientId: string): void {
  const existing = pendingTimers.get(patientId);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(patientId);
  }
}

/**
 * Schedule an outbound call at runAt. Returns false if delay is out of range or
 * patient phone / BASE_URL is unavailable.
 */
export function scheduleNearTermOutboundCall(options: {
  patientId: string;
  runAt: Date;
}): boolean {
  const delayMs = options.runAt.getTime() - Date.now();
  if (delayMs <= 0 || delayMs > NEAR_TERM_CALLBACK_MAX_MS) {
    return false;
  }

  cancelNearTermOutboundCall(options.patientId);

  const timeout = setTimeout(() => {
    pendingTimers.delete(options.patientId);
    void executeNearTermOutboundCall(options.patientId).catch((error) => {
      logger.error('Near-term patient callback failed', error, {
        patientId: options.patientId,
      });
    });
  }, delayMs);
  timeout.unref?.();

  pendingTimers.set(options.patientId, timeout);

  logger.info('Scheduled near-term patient callback', {
    callflowEvent: 'schedule.callback.armed',
    patientId: options.patientId,
    delayMs,
    runAt: options.runAt.toISOString(),
  });

  return true;
}

async function executeNearTermOutboundCall(patientId: string): Promise<void> {
  logger.info('Near-term callback timer fired', {
    callflowEvent: 'schedule.callback.fired',
    patientId,
  });

  // Admin "Stop all calls & texts" (global outreach hold).
  if (await isOutreachOnHold()) {
    logger.warn('Skipping near-term callback — global outreach hold is active', {
      callflowEvent: 'schedule.callback.skipped',
      reason: 'outreach_hold',
      patientId,
    });
    return;
  }

  const patient = await patientRepository.findById(patientId);
  if (!patient?.phone) {
    logger.warn('Skipping near-term callback — patient phone missing', {
      callflowEvent: 'schedule.callback.skipped',
      reason: 'patient_phone_missing',
      patientId,
    });
    return;
  }

  const baseUrl = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
  if (baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1')) {
    logger.warn('Skipping near-term callback — BASE_URL is not publicly reachable', {
      callflowEvent: 'schedule.callback.skipped',
      reason: 'base_url_not_public',
      patientId,
      baseUrl,
    });
    return;
  }

  const voiceWsUrl = process.env.VOICE_WS_URL;
  const voice = createVoiceClient(undefined, baseUrl);

  const callGuidance =
    'Continue the care conversation the patient asked to resume. They requested this callback.';

  if (voiceWsUrl && !voiceWsUrl.includes('localhost')) {
    const { streamingSessionRepository } = await import(
      '../../storage/src/repositories/streaming-session-repository'
    );
    const { callRecordRepository } = await import(
      '../../storage/src/repositories/call-record-repository'
    );

    // Block 11: resolve who we are actually calling before the session exists,
    // so the session carries contactedRole from the start.
    const dialTarget = await resolveOutboundDialTarget(patient);

    // Demo-org dial guard: refuse a number outside DEMO_ALLOWED_PHONES before
    // a session row exists, using this file's existing skip mechanism.
    const guard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: dialTarget.phone,
    });
    if (!guard.allowed) {
      logger.warn('Skipping near-term callback — demo dial guard refused the number', {
        callflowEvent: 'schedule.callback.skipped',
        reason: guard.reason,
        patientId,
        contactedRole: dialTarget.role,
      });
      return;
    }

    const session = await streamingSessionRepository.create({
      patientId: patient.id,
      direction: 'outbound',
      status: 'connecting',
      contactedRole: dialTarget.role,
      contactedTargetId: dialTarget.caregiver?.targetId ?? null,
    });

    const qp = new URLSearchParams({
      sessionId: session.id,
      callGuidance: callGuidance.slice(0, 2000),
      initiatedBy: 'patient_requested_callback',
    });

    const realtimeBaseUrl = voiceWsUrl
      .replace('wss://', 'https://')
      .replace('ws://', 'http://')
      .replace(/\/ws\/voice.*$/, '');

    const twimlUrl = `${realtimeBaseUrl}/api/voice/outbound-twiml?${qp.toString()}`;
    const statusCallbackUrl = `${realtimeBaseUrl}/webhooks/twilio/outbound-call-status`;
    const recordingStatusCallback = `${realtimeBaseUrl}/webhooks/twilio/recording-status`;

    logger.info('Placing near-term realtime patient callback', {
      callflowEvent: 'schedule.callback.placing',
      patientId,
      sessionId: session.id,
      twimlUrl,
    });

    // Record from answer so patient-requested callbacks are captured too.
    // Block 11: dial the primary-contact caregiver when one is designated.
    const amdPatient = await amdSkipPatientFor(patient);
    const call = await voice.makeCall(
      dialTarget.phone,
      twimlUrl,
      statusCallbackUrl,
      recordingStatusCallback,
      undefined,
      amdPatient,
    );

    // Pending call_recordings row so the recording-status callback can store it.
    try {
      const { callRecordingRepository } = await import(
        '../../storage/src/repositories/call-recording-repository'
      );
      await callRecordingRepository.create({
        callSid: call.sid,
        sessionId: session.id,
        patientId: patient.id,
        status: 'pending',
      });
    } catch (recErr) {
      logger.warn('Failed to insert pending call_recordings row for near-term callback', {
        patientId,
        error: recErr instanceof Error ? recErr.message : 'Unknown error',
      });
    }

    await callRecordRepository.create({
      patientId: patient.id,
      twilioCallSid: call.sid,
      initiatedBy: 'patient_requested_callback',
      callStatus: 'queued',
      createdAt: new Date(),
    });

    await streamingSessionRepository.update(session.id, {
      callSid: call.sid,
      status: 'connecting',
    });

    logger.info('Near-term patient callback placed', {
      callflowEvent: 'schedule.callback.placed',
      patientId,
      sessionId: session.id,
      callSid: call.sid,
    });
    return;
  }

  logger.warn('Skipping near-term callback — VOICE_WS_URL not configured for realtime', {
    callflowEvent: 'schedule.callback.skipped',
    reason: 'voice_ws_url_not_configured',
    patientId,
  });
}

/**
 * Fire ONE already-scheduled protocol touchpoint at runAt, in-process. For a
 * process with no every-minute worker (local dev: ENABLE_BACKGROUND_SCHEDULER
 * off), so a near-term touchpoint doesn't age out. Unlike the callback timer
 * above it goes through executeSingleTouchpoint: the touchpoint's own guidance
 * and variant, the outreach hold, the demo dial guard, the checklist, and the
 * touchpoint is marked dispatched so a later sweep never dials it twice.
 * Lost on process restart; POST /api/protocols/touchpoints/:id/execute is the
 * manual fallback.
 */
const pendingTouchpointTimers = new Map<string, NodeJS.Timeout>();

/** Small beat after scheduledAt so executeSingleTouchpoint doesn't see it as future. */
const TOUCHPOINT_TIMER_GRACE_MS = 5_000;

export function scheduleNearTermTouchpointExecution(options: {
  touchpointId: string;
  runAt: Date;
}): boolean {
  const delayMs = options.runAt.getTime() - Date.now() + TOUCHPOINT_TIMER_GRACE_MS;
  if (delayMs <= 0 || delayMs > NEAR_TERM_CALLBACK_MAX_MS + TOUCHPOINT_TIMER_GRACE_MS) {
    return false;
  }

  const existing = pendingTouchpointTimers.get(options.touchpointId);
  if (existing) clearTimeout(existing);

  const timeout = setTimeout(() => {
    pendingTouchpointTimers.delete(options.touchpointId);
    void import('./protocol-executor')
      .then(({ executeSingleTouchpoint }) => executeSingleTouchpoint(options.touchpointId))
      .then((result) => {
        logger.info('Near-term touchpoint timer fired', {
          touchpointId: options.touchpointId,
          success: result.success,
          message: result.message,
        });
      })
      .catch((error) => {
        logger.error('Near-term touchpoint timer failed', error, { touchpointId: options.touchpointId });
      });
  }, delayMs);
  timeout.unref?.();

  pendingTouchpointTimers.set(options.touchpointId, timeout);
  logger.info('Armed near-term touchpoint timer', {
    touchpointId: options.touchpointId,
    runAt: options.runAt.toISOString(),
    delayMs,
  });
  return true;
}

/**
 * How many in-memory timers are waiting (callbacks and near-term touchpoints).
 * A restart loses them, so the deploy-readiness check treats any as "wait".
 */
export function pendingNearTermTimerCount(): number {
  return pendingTimers.size + pendingTouchpointTimers.size;
}
