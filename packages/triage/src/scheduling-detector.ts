/**
 * Scheduling Detector
 * Handles OpenAI function calling for appointment scheduling detection
 * Follows the pattern established in escalation-detector.ts
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { createLogger } from '../../common/src/logger';
import { scheduledAppointmentRepository } from '../../storage/src/repositories/scheduled-appointment-repository';
import { emitSchedulingCreated } from './event-registry';
import {
  autoBookPendingOutreachCall,
  parseSuggestedDate,
} from './outreach-call-booking';
import { appointmentTypes } from './scheduling-prompts';
import { PATIENT_CONFIRMED_CALLBACK_RULE_EN } from './scheduling-confirmation';

const logger = createLogger('scheduling-detector');

type SchedulingToolArgs = {
  appointmentType?: string;
  suggestedDate?: string;
  suggestedTime?: string;
  provider?: string;
  location?: string;
  reason?: string;
  patientMessage?: string;
  priority?: string;
  patientConfirmed?: boolean;
};

function hasConcreteSchedulingDetails(args: SchedulingToolArgs): boolean {
  return Boolean(
    (typeof args.suggestedDate === 'string' && args.suggestedDate.trim()) ||
      (typeof args.suggestedTime === 'string' && args.suggestedTime.trim()) ||
      (typeof args.provider === 'string' && args.provider.trim()) ||
      (typeof args.location === 'string' && args.location.trim())
  );
}

function looksLikeEscalationOnlyFollowUp(args: SchedulingToolArgs): boolean {
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const patientMessage = typeof args.patientMessage === 'string' ? args.patientMessage.trim() : '';
  const combined = `${reason} ${patientMessage}`.toLowerCase();

  const escalationSignals = [
    /\brapid weight gain\b/,
    /\bcare team review\b/,
    /\balert (?:the )?care team\b/,
    /\bnotify (?:the )?care team\b/,
    /\burgent(?:ly)?\b/,
    /\bshortness of breath\b/,
    /\bnew swelling\b/,
    /\bworsening swelling\b/,
    /\bdizzy\b/,
    /\bnear-?falls?\b/,
  ];

  const schedulingIntentSignals = [
    /\bcall me back\b/,
    /\bcall back\b/,
    /\bcall me\b/,
    /\bschedule\b/,
    /\bappointment\b/,
    /\bvisit\b/,
    /\btomorrow\b/,
    /\bnext week\b/,
    /\bmonday|tuesday|wednesday|thursday|friday|saturday|sunday\b/,
    /\bmorning\b|\bafternoon\b|\bevening\b/,
    /\bin \d+\s+(?:minute|minutes|hour|hours|day|days)\b/,
  ];

  return (
    args.appointmentType === 'follow_up_visit' &&
    args.patientConfirmed === true &&
    !hasConcreteSchedulingDetails(args) &&
    escalationSignals.some((pattern) => pattern.test(combined)) &&
    !schedulingIntentSignals.some((pattern) => pattern.test(combined))
  );
}

export function shouldIgnoreSchedulingToolCall(args: SchedulingToolArgs): boolean {
  return looksLikeEscalationOnlyFollowUp(args);
}

/**
 * Get OpenAI function definition for creating scheduled appointments
 */
export function getSchedulingTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'create_scheduled_appointment',
      description:
        'Schedule an appointment, reschedule an upcoming outreach call, or book a patient-requested callback (e.g. "call me in two minutes", "call back tomorrow afternoon"). Logs clinical appointment requests for care team review and schedules outbound voice callbacks when the patient confirms timing.',
      parameters: {
        type: 'object',
        properties: {
          appointmentType: {
            type: 'string',
            enum: appointmentTypes,
            description:
              'Type of appointment being scheduled (e.g., follow_up_visit, specialist_referral, lab_work)',
          },
          suggestedDate: {
            type: 'string',
            description:
              'When they want to be called or seen: ISO date (YYYY-MM-DD), or natural language like "tomorrow", "Monday", "in 2 minutes", "in an hour", "next week"',
          },
          suggestedTime: {
            type: 'string',
            description:
              'Additional time detail if needed (e.g., "morning", "afternoon", "2:00 PM", "in 5 minutes")',
          },
          provider: {
            type: 'string',
            description:
              'Provider name if mentioned (e.g., "Dr. Smith", "my cardiologist", "the heart doctor")',
          },
          location: {
            type: 'string',
            description: 'Location preference if patient mentioned one',
          },
          reason: {
            type: 'string',
            description: 'Brief clinical reason for the appointment based on conversation context',
          },
          patientMessage: {
            type: 'string',
            description: 'Key patient statement that led to scheduling this appointment',
          },
          priority: {
            type: 'string',
            enum: ['urgent', 'normal', 'low'],
            description:
              'Priority level - use "urgent" only if patient expressed urgency or clinical situation warrants it',
          },
          patientConfirmed: {
            type: 'boolean',
            description: `${PATIENT_CONFIRMED_CALLBACK_RULE_EN} Required for the callback to actually be scheduled.`,
          },
        },
        required: ['appointmentType', 'reason', 'patientMessage', 'patientConfirmed'],
      },
    },
  };
}

/**
 * CC-14: mid-call appointment-change confirmation.
 *
 * When a patient mentions an existing appointment moved or changed, Heather
 * restates the change ("So your cardiology appointment moved to the 24th at
 * 2pm — did I get that right?") and records it here as a PENDING-REVIEW row.
 * Nothing auto-commits: the row lands in the existing scheduled-appointment
 * approval queue and a care manager applies or discards it via the existing
 * approve/reject flow. Ships dark behind FEATURE_APPT_CONFIRM.
 */
export function getUpdateAppointmentTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'update_appointment',
      description:
        'Record a patient-reported change to an existing appointment (moved, rescheduled, new time) for care-team review. First restate the change back to the patient and get their confirmation, then call this. The care team reviews and applies it — do not tell the patient the appointment is already updated, say the care team will confirm it.',
      parameters: {
        type: 'object',
        properties: {
          appointmentId: {
            type: 'string',
            description:
              'The id of the appointment being changed, if known from context. Omit when unknown.',
          },
          description: {
            type: 'string',
            description:
              'Which appointment changed, in plain words (e.g. "cardiology follow-up with Dr. Smith").',
          },
          newDate: {
            type: 'string',
            description:
              'The new date the patient reported: ISO (YYYY-MM-DD) or natural language ("the 24th", "next Tuesday").',
          },
          newTime: {
            type: 'string',
            description: 'The new time if the patient mentioned one (e.g. "2:00 PM", "morning").',
          },
          patientMessage: {
            type: 'string',
            description: 'The key patient statement reporting the change, as said.',
          },
        },
        required: ['description', 'newDate'],
      },
    },
  };
}

export async function processUpdateAppointmentToolCall(
  patientId: string,
  transcriptId: string | undefined,
  functionArgs: string | object
): Promise<string> {
  const args = typeof functionArgs === 'string' ? JSON.parse(functionArgs) : functionArgs;
  const { appointmentId, description, newDate, newTime, patientMessage } = args as {
    appointmentId?: string;
    description?: string;
    newDate?: string;
    newTime?: string;
    patientMessage?: string;
  };

  if (!patientId) {
    throw new Error('Missing patientId in processUpdateAppointmentToolCall');
  }
  if (!description || !newDate) {
    return JSON.stringify({
      status: 'error',
      message: 'description and newDate are required to record an appointment change.',
    });
  }

  // If the model referenced an appointment id, keep the link only when it
  // really belongs to this patient — a hallucinated/foreign id is dropped.
  let linkedAppointmentId: string | null = null;
  if (appointmentId) {
    const existing = await scheduledAppointmentRepository
      .findById(appointmentId)
      .catch(() => null);
    if (existing && existing.patientId === patientId) {
      linkedAppointmentId = existing.id;
    }
  }

  const parsedDate = parseSuggestedDate(newDate);
  const changeSummary = `Patient reported appointment change: ${description} → ${newDate}${
    newTime ? ` at ${newTime}` : ''
  }${linkedAppointmentId ? ` (changes appointment ${linkedAppointmentId})` : ''}`;

  const pending = await scheduledAppointmentRepository.create({
    patientId,
    transcriptId: transcriptId || null,
    appointmentType: 'appointment_change',
    suggestedDate: parsedDate,
    suggestedTime: newTime || null,
    provider: null,
    location: null,
    reason: changeSummary,
    patientMessage: patientMessage || null,
    aiResponse: '',
    patientConfirmed: true,
    status: 'pending_approval',
    source: 'ai_detected',
    priority: 'normal',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  logger.info('Appointment change recorded for review', {
    pendingChangeId: pending.id,
    patientId,
    linkedAppointmentId,
  });

  return JSON.stringify({
    status: 'pending_review',
    pendingChangeId: pending.id,
    message:
      'Change recorded for care-team review. Tell the patient the care team will confirm the updated appointment; do not say it is already updated.',
  });
}

/**
 * Process scheduling function call from OpenAI
 */
export async function processSchedulingToolCall(
  patientId: string,
  transcriptId: string | undefined,
  functionArgs: string | object,
  aiResponse: string
): Promise<string> {
  try {
    const args = typeof functionArgs === 'string' ? JSON.parse(functionArgs) : functionArgs;

    const {
      appointmentType,
      suggestedDate,
      suggestedTime,
      provider,
      location,
      reason,
      patientMessage,
      priority,
      patientConfirmed,
    } = args;

    if (shouldIgnoreSchedulingToolCall(args)) {
      logger.warn('Ignoring scheduling tool call that looks like an escalation follow-up misfire', {
        patientId,
        appointmentType,
        reason,
        patientMessage,
      });

      return JSON.stringify({
        ignored: true,
        reason: 'likely_escalation_followup_misfire',
      });
    }

    if (!patientId) {
      throw new Error('Missing patientId in processSchedulingToolCall');
    }

    logger.info('Processing scheduling tool call', {
      patientId,
      appointmentType,
      priority: priority || 'normal',
      patientConfirmed,
    });

    const parsedDate = parseSuggestedDate(suggestedDate);

    const scheduledAppointment = await scheduledAppointmentRepository.create({
      patientId,
      transcriptId: transcriptId || null,
      appointmentType,
      suggestedDate: parsedDate,
      suggestedTime: suggestedTime || null,
      provider: provider || null,
      location: location || null,
      reason: reason || null,
      patientMessage: patientMessage || null,
      aiResponse,
      patientConfirmed: patientConfirmed || false,
      status: 'pending_approval',
      source: 'ai_detected',
      priority: priority || 'normal',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    logger.info('Scheduled appointment created', {
      appointmentId: scheduledAppointment.id,
      appointmentType,
      patientId,
      status: 'pending_approval',
    });

    emitSchedulingCreated({
      ...scheduledAppointment,
      suggestedDate: scheduledAppointment.suggestedDate ?? undefined,
      suggestedTime: scheduledAppointment.suggestedTime ?? undefined,
      provider: scheduledAppointment.provider ?? undefined,
      location: scheduledAppointment.location ?? undefined,
      reason: scheduledAppointment.reason ?? undefined,
      patientMessage: scheduledAppointment.patientMessage ?? undefined,
      aiResponse: scheduledAppointment.aiResponse ?? undefined,
      patientConfirmed: scheduledAppointment.patientConfirmed ?? undefined,
      priority: scheduledAppointment.priority ?? undefined,
      status: scheduledAppointment.status ?? 'pending_approval',
      source: scheduledAppointment.source ?? 'ai_detected',
    });

    const autoBook = await autoBookPendingOutreachCall(patientId, {
      suggestedDate,
      suggestedTime,
      patientConfirmed: patientConfirmed || false,
    });

    return JSON.stringify({
      appointmentId: scheduledAppointment.id,
      status: 'pending_approval',
      outreachCallBooked: autoBook.booked,
      outreachCallScheduledAt: autoBook.scheduledAt || null,
      outreachCallSource: autoBook.source || null,
      nearTermTimerArmed: autoBook.nearTermTimerArmed || false,
    });
  } catch (error) {
    logger.error('Error processing scheduling tool call', error);
    throw error;
  }
}
