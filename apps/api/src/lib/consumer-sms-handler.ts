/**
 * Consumer inbound SMS (Wave 3.1 / 4.2). Called from the Twilio SMS webhook
 * for patients whose caseContext marks them as consumers, AFTER the STOP
 * keyword block and BEFORE the pilot START/HELP/YES handlers (which would
 * otherwise swallow a consumer's "YES" approval reply as an HF opt-in).
 *
 * Precedence inside: START/HELP → pending approval (YES / NO) → chat brain.
 * Every inbound/outbound is persisted; the reply goes out via sendSMSWithRetry.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { createOpenAIClient } from '../../../../packages/models/src/openai-client';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import { agentActionRepository } from '../../../../packages/storage/src/repositories/agent-goal-repository';
import type { Patient } from '../../../../packages/storage/src/db';
import { resumeStalledGoalsForPatient } from '../../../../packages/triage/src/consumer-goal-state';
import { runConsumerChatTurn } from '../llm/consumer-chat';
import { approvePendingAction, classifyApprovalReply, declinePendingAction } from '../llm/consumer-orchestrator';

const logger = createLogger('consumer-sms-handler');

export const CONSUMER_HELP_TEXT =
  "Heather (MedComm) — your personal health agent. Text me what you need help with: appointments, referrals, prescriptions, questions. I ask before I call or book anything. Msg frequency varies; msg&data rates may apply. In an emergency call 911. Reply STOP to opt out.";

export const CONSUMER_WELCOME_BACK_TEXT =
  "Welcome back 💙 I'm here. Text me what you're dealing with and I'll take it from there. In an emergency call 911. Reply STOP to opt out.";

export interface ConsumerSmsResult {
  handled: 'help' | 'start' | 'approval_yes' | 'approval_no' | 'chat';
  reply: string;
}

/** Route one inbound consumer SMS and send the reply. */
export async function handleConsumerInboundSms(input: {
  patient: Patient;
  body: string;
  twilioSid?: string;
  now?: Date;
}): Promise<ConsumerSmsResult> {
  const now = input.now ?? new Date();
  const text = input.body.trim();
  const upper = text.toUpperCase();

  await messageRepository.create({
    patientId: input.patient.id,
    direction: 'inbound',
    content: text,
    channel: 'sms',
    twilioSid: input.twilioSid,
    createdAt: now,
  });

  let result: ConsumerSmsResult;
  if (upper === 'START' || upper === 'UNSTOP') {
    await patientRepository.setOptOut(input.patient.id, false);
    await consentRepository.logConsentEvent({ patientId: input.patient.id, event: 'opt_in', channel: 'sms', reason: `START keyword ("${upper}")` });
    result = { handled: 'start', reply: CONSUMER_WELCOME_BACK_TEXT };
  } else if (upper === 'HELP' || upper === 'INFO') {
    result = { handled: 'help', reply: CONSUMER_HELP_TEXT };
  } else {
    // A user texting at all un-parks goals stalled on "no response".
    await resumeStalledGoalsForPatient(input.patient.id, ['no_response', 'approval_expired'], { at: now }).catch(() => []);

    const pending = await agentActionRepository.findPendingApprovalForPatient(input.patient.id);
    const kind = pending ? classifyApprovalReply(text) : 'other';
    if (pending && kind === 'yes') {
      result = { handled: 'approval_yes', reply: await approvePendingAction(pending, { via: 'sms', response: text, now }) };
    } else if (pending && kind === 'no') {
      result = { handled: 'approval_no', reply: await declinePendingAction(pending, { via: 'sms', response: text, now }) };
    } else {
      const openaiClient = createOpenAIClient();
      const turn = await runConsumerChatTurn({
        patient: input.patient,
        organizationId: input.patient.organizationId ?? null,
        inboundText: text,
        openaiClient,
        historyIncludesInbound: true,
        now,
      });
      result = { handled: 'chat', reply: turn.reply };
    }
  }

  await messageRepository.create({
    patientId: input.patient.id,
    direction: 'outbound',
    content: result.reply,
    channel: 'sms',
    createdAt: new Date(),
  });
  try {
    // A reply to a text the person sent: the reply-path hook, the same one
    // webhooks.ts uses for every inbound reply, so an admin's outreach stop
    // (which blocks only outreach) never leaves an inbound text unanswered.
    const { assertAutomatedContactAllowedForSafetyPath } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    const demoGuard = await assertAutomatedContactAllowedForSafetyPath({
      patientId: input.patient.id,
      organizationId: input.patient.organizationId,
      to: input.patient.phone,
    });
    if (!demoGuard.allowed) {
      logger.warn('Consumer reply blocked by the demo dial guard', {
        patientId: input.patient.id,
        reason: demoGuard.reason,
      });
    } else {
      const sms = createSMSClient();
      await sms.sendSMSWithRetry({ to: input.patient.phone, body: result.reply });
    }
  } catch (error) {
    logger.error('Consumer reply SMS failed', error, { patientId: input.patient.id });
  }
  logger.info('Consumer SMS handled', { patientId: input.patient.id, handled: result.handled, replyLength: result.reply.length });
  return result;
}
