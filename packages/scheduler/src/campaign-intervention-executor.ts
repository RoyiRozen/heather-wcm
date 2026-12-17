/**
 * Campaign Intervention Executor
 * Executes due scheduled_interventions (SMS + call) for patient campaign assignments.
 */

import { patientCampaignRepository } from '../../storage/src/repositories/patient-campaign-repository';
import { createSMSClient } from '../../transport/src/sms-client';
import { createVoiceClient } from '../../transport/src/voice-client';
import { createLogger } from '../../common/src/logger';
import { isOutreachOnHold } from '../../storage/src/lib/outreach-hold';
import { assertAutomatedContactAllowed } from '../../storage/src/lib/outbound-dial-target';
import { amdSkipPatientFor } from '../../storage/src/lib/amd-skip-patient';
import type { Patient, ScheduledIntervention } from '../../storage/src/schema';
import { personalizeGreeting } from './personalize-greeting';

const logger = createLogger('campaign-intervention-executor');

let smsClient: ReturnType<typeof createSMSClient> | undefined;
let voiceClient: ReturnType<typeof createVoiceClient> | undefined;

function getSMSClient() {
  if (!smsClient) smsClient = createSMSClient();
  return smsClient;
}

function getVoiceClient() {
  if (!voiceClient) {
    const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
    voiceClient = createVoiceClient(undefined, rawBaseUrl.replace(/\/+$/, ''));
  }
  return voiceClient;
}

function extractMessage(intervention: ScheduledIntervention, patient: Patient): string {
  const content = (intervention.content || {}) as Record<string, unknown>;
  const template =
    (typeof content.messageTemplate === 'string' && content.messageTemplate) ||
    (typeof content.message === 'string' && content.message) ||
    'Hi! This is your care team checking in. How are you feeling today?';

  return personalizeGreeting(template, patient.firstName);
}

function extractCallGuidance(intervention: ScheduledIntervention): string {
  const content = (intervention.content || {}) as Record<string, unknown>;
  const topic = typeof content.topic === 'string' ? content.topic : 'follow_up';
  return (
    (typeof content.messageTemplate === 'string' && content.messageTemplate) ||
    `Purpose: ${topic.replace(/_/g, ' ')}`
  );
}

async function executeSMSIntervention(
  intervention: ScheduledIntervention,
  patient: Patient
): Promise<void> {
  const sms = getSMSClient();
  const body = extractMessage(intervention, patient);

  // Demo-org dial guard: recorded with this file's existing intervention
  // outcome mechanism so the campaign moves on instead of retrying forever.
  const guard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!guard.allowed) {
    logger.warn('Campaign SMS blocked by the demo dial guard', {
      patientId: patient.id,
      interventionId: intervention.id,
      reason: guard.reason,
    });
    await patientCampaignRepository.updateScheduledIntervention(intervention.id, {
      status: 'skipped',
      executedAt: new Date(),
      result: { channel: 'sms', blockedReason: guard.reason },
    });
    return;
  }

  await sms.sendSMS({ to: patient.phone, body });

  await patientCampaignRepository.updateScheduledIntervention(intervention.id, {
    status: 'completed',
    executedAt: new Date(),
    result: { channel: 'sms', messageLength: body.length },
  });
}

async function executeCallIntervention(
  intervention: ScheduledIntervention,
  patient: Patient
): Promise<void> {
  const voice = getVoiceClient();
  const baseUrl = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const voiceWsUrl = process.env.VOICE_WS_URL;
  const callGuidance = extractCallGuidance(intervention).slice(0, 2000);

  // Demo-org dial guard, before any session/call row exists.
  const guard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!guard.allowed) {
    logger.warn('Campaign call blocked by the demo dial guard', {
      patientId: patient.id,
      interventionId: intervention.id,
      reason: guard.reason,
    });
    await patientCampaignRepository.updateScheduledIntervention(intervention.id, {
      status: 'skipped',
      executedAt: new Date(),
      result: { channel: 'call', blockedReason: guard.reason },
    });
    return;
  }

  if (baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1')) {
    throw new Error(
      `Twilio requires a publicly accessible URL, but BASE_URL is ${baseUrl}.`
    );
  }

  if (voiceWsUrl && !voiceWsUrl.includes('localhost')) {
    const { streamingSessionRepository } = await import(
      '../../storage/src/repositories/streaming-session-repository'
    );

    const session = await streamingSessionRepository.create({
      patientId: patient.id,
      direction: 'outbound',
      status: 'connecting',
    });

    const qp = new URLSearchParams({
      sessionId: session.id,
      callGuidance,
      initiatedBy: 'campaign_executor',
    });

    const realtimeBaseUrl = voiceWsUrl
      .replace('wss://', 'https://')
      .replace('ws://', 'http://')
      .replace(/\/ws\/voice.*$/, '');

    const twimlUrl = `${realtimeBaseUrl}/api/voice/outbound-twiml?${qp.toString()}`;
    const statusCallbackUrl = `${realtimeBaseUrl}/webhooks/twilio/outbound-call-status`;

    const amdPatient = await amdSkipPatientFor(patient);
    const call = await voice.makeCall(patient.phone, twimlUrl, statusCallbackUrl, undefined, undefined, amdPatient);

    const { callRecordRepository } = await import(
      '../../storage/src/repositories/call-record-repository'
    );
    await callRecordRepository.create({
      patientId: patient.id,
      twilioCallSid: call.sid,
      initiatedBy: 'campaign_executor',
      callStatus: 'queued',
      createdAt: new Date(),
    });

    await streamingSessionRepository.update(session.id, {
      callSid: call.sid,
      status: 'connecting',
    });
  } else {
    const params = new URLSearchParams({
      patientId: patient.id,
      touchpointPurpose: extractCallGuidance(intervention).slice(0, 200),
    });
    const twimlUrl = `${baseUrl}/webhooks/twilio/outbound-call-connected?${params.toString()}`;
    const statusCallbackUrl = `${baseUrl}/webhooks/twilio/outbound-call-status`;
    const amdPatient = await amdSkipPatientFor(patient);
    await voice.makeCall(patient.phone, twimlUrl, statusCallbackUrl, undefined, undefined, amdPatient);
  }

  await patientCampaignRepository.updateScheduledIntervention(intervention.id, {
    status: 'completed',
    executedAt: new Date(),
    result: { channel: 'call', callGuidancePreview: callGuidance.slice(0, 120) },
  });
}

export async function executeDueCampaignInterventions(): Promise<{
  executed: number;
  errors: number;
}> {
  let executed = 0;
  let errors = 0;

  try {
    // Admin "Stop all calls & texts" (global outreach hold): leave interventions
    // pending; they are re-evaluated on the next tick once the hold is lifted.
    if (await isOutreachOnHold()) {
      logger.info('Campaign interventions skipped — global outreach hold is active');
      return { executed, errors };
    }
    const due = await patientCampaignRepository.findDueInterventions(new Date());
    if (due.length === 0) {
      return { executed, errors };
    }

    logger.info('Executing due campaign interventions', { count: due.length });

    for (const { intervention, patient } of due) {
      // Claim before sending: a second pass that read the same row stands down.
      // A row that is claimed and then lost to a crash stays unsent on purpose
      // (never a double text or call); its executedAt shows when it was claimed.
      if (!(await patientCampaignRepository.claimInterventionForSend(intervention.id))) {
        logger.info('Campaign intervention already claimed by another pass', { interventionId: intervention.id });
        continue;
      }
      try {
        if (intervention.type === 'sms') {
          await executeSMSIntervention(intervention, patient);
        } else if (intervention.type === 'call') {
          await executeCallIntervention(intervention, patient);
        } else {
          logger.warn('Unsupported campaign intervention type', {
            id: intervention.id,
            type: intervention.type,
          });
          // Nov 23, 2026 (code review): the row is claimed (executedAt set), so
          // leaving it 'pending' would hide it forever with no trace. Close it
          // as skipped with the reason instead.
          await patientCampaignRepository.updateScheduledIntervention(intervention.id, {
            status: 'skipped',
            result: { error: `unsupported_type:${String(intervention.type)}` },
          });
          continue;
        }

        executed++;
      } catch (error) {
        errors++;
        logger.error('Failed to execute campaign intervention', {
          interventionId: intervention.id,
          type: intervention.type,
          error: error instanceof Error ? error.message : 'Unknown error',
        });

        await patientCampaignRepository.updateScheduledIntervention(intervention.id, {
          status: 'skipped',
          executedAt: new Date(),
          result: {
            error: error instanceof Error ? error.message : 'Unknown error',
          },
        });
      }
    }
  } catch (error) {
    logger.error('Campaign intervention executor failed', error);
    errors++;
  }

  return { executed, errors };
}
