/**
 * schedule_patient_message — lets Heather agree a follow-up TEXT with the patient
 * the same way she agrees a callback.
 *
 * Writes a `sms` touchpoint on the patient's protocol rather than a row in
 * scheduled_appointments, for two reasons: the Clinician Dashboard calendar
 * already plots protocol touchpoints for both channels, and protocol-executor
 * already knows how to send them. Nothing new has to learn about scheduled
 * messages for them to appear and fire.
 *
 * Heather drafts the body during the call. It is stored as the touchpoint's
 * messageTemplate and sent as-is, so the tool description constrains it hard:
 * short, plain, no clinical instruction, no dosing, nothing that reads as advice
 * arriving unprompted days later.
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions';

/** Cap matches a single SMS segment with room for the program footer. */
export const MAX_SCHEDULED_MESSAGE_CHARS = 280;

export const SCHEDULED_MESSAGE_PURPOSES = [
  'medication_refill_reminder',
  'appointment_reminder',
  'weigh_in_reminder',
  'check_in_nudge',
  'care_team_follow_up',
  'other',
] as const;

export type ScheduledMessagePurpose = (typeof SCHEDULED_MESSAGE_PURPOSES)[number];

export function getScheduledMessageTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'schedule_patient_message',
      description:
        'Schedule a text message to be sent to this patient at an agreed future time. Use when the patient asks to be texted, or agrees to a reminder you offered (a refill, an appointment, a weigh-in). Only call this after the patient has agreed to BOTH the text and a time. Do not use it to send something now, and do not use it for anything urgent — anything that cannot wait belongs in an escalation.',
      parameters: {
        type: 'object',
        properties: {
          scheduledAt: {
            type: 'string',
            description:
              'When to send it: ISO date-time if known (YYYY-MM-DDTHH:mm), or natural language the patient agreed to, like "tomorrow at 6pm", "Friday morning", "in 3 days".',
          },
          purpose: {
            type: 'string',
            enum: [...SCHEDULED_MESSAGE_PURPOSES],
            description: 'What this message is for, for the care team’s calendar.',
          },
          messageBody: {
            type: 'string',
            description: `The exact text to send, ${MAX_SCHEDULED_MESSAGE_CHARS} characters or fewer. Write it as a short, warm reminder in plain language, in the second person. It will be sent exactly as written, days after this call, with no one reviewing it first. NEVER include dosing, a medication change, clinical instruction, test results, or anything that reads as advice. Keep it to a reminder plus an offer to reply. Example: "Hi Mitchel — this is Heather from your care team. Just a reminder to pick up your aspirin refill. Reply here if you hit any trouble."`,
          },
          patientAgreedTime: {
            type: 'boolean',
            description:
              'True only when the patient explicitly agreed to this time. If you proposed it and they have not answered yet, do not call this tool.',
          },
          patientMessage: {
            type: 'string',
            description: 'What the patient said that led to scheduling this message.',
          },
        },
        required: ['scheduledAt', 'purpose', 'messageBody', 'patientAgreedTime'],
      },
    },
  };
}

export interface ScheduledMessageArgs {
  scheduledAt?: unknown;
  purpose?: unknown;
  messageBody?: unknown;
  patientAgreedTime?: unknown;
  patientMessage?: unknown;
}

export type ScheduledMessageValidation =
  | { ok: true; messageBody: string; purpose: ScheduledMessagePurpose }
  | { ok: false; error: string; speakToPatient: string };

/**
 * Guard the body before it is stored. The model is asked for a safe message in
 * the tool description, but this is content that goes to a patient unattended,
 * so the constraints that matter are enforced rather than requested.
 */
export function validateScheduledMessage(args: ScheduledMessageArgs): ScheduledMessageValidation {
  const body = typeof args.messageBody === 'string' ? args.messageBody.trim() : '';
  if (!body) {
    return {
      ok: false,
      error: 'messageBody is required',
      speakToPatient: 'I could not set that reminder up. Let me note it for your care team instead.',
    };
  }
  if (body.length > MAX_SCHEDULED_MESSAGE_CHARS) {
    return {
      ok: false,
      error: `messageBody exceeds ${MAX_SCHEDULED_MESSAGE_CHARS} characters`,
      speakToPatient:
        'I could not set that reminder up. Let me note it for your care team instead.',
    };
  }
  if (args.patientAgreedTime !== true) {
    return {
      ok: false,
      error: 'patientAgreedTime must be true — confirm the time with the patient first',
      speakToPatient: 'Before I set that up — what time would work best for you?',
    };
  }

  const purpose = SCHEDULED_MESSAGE_PURPOSES.includes(args.purpose as ScheduledMessagePurpose)
    ? (args.purpose as ScheduledMessagePurpose)
    : 'other';

  return { ok: true, messageBody: body, purpose };
}
