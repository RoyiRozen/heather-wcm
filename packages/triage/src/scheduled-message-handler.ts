/**
 * Persist a message Heather agreed with the patient as an `sms` protocol
 * touchpoint, so it lands on the Clinician Dashboard calendar and is sent by the
 * same protocol-executor that runs scheduled calls.
 */

import { createLogger } from '../../common/src/logger';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { parseSuggestedDate } from './outreach-call-booking';
import { isPatientOutreachStoppedError } from '../../storage/src/lib/patient-outreach-stop';
import {
  validateScheduledMessage,
  type ScheduledMessageArgs,
} from './scheduled-message-tool';

const logger = createLogger('scheduled-message');

/** Refuse to schedule further out than the program plausibly plans for. */
const MAX_SCHEDULE_HORIZON_DAYS = 90;

export interface ScheduledMessageResult {
  status: 'success' | 'error';
  scheduledAt?: string;
  touchpointId?: string;
  /** Line for Heather to say. Present on both success and failure. */
  speakToPatient: string;
  message?: string;
}

export async function processScheduledMessageToolCall(
  patientId: string,
  functionArgs: string | object,
  options?: {
    /**
     * Whether a patient with no active protocol may have a lightweight ad-hoc one
     * created for them. False in pilot/study posture, where a patient must stay on
     * their single approved, version-tagged protocol — the same rule the
     * /scheduled-calls endpoint enforces. Passed in rather than read here so the
     * policy stays in the app layer and this package has no opinion on it.
     */
    allowAdHocProtocolCreation?: boolean;
  }
): Promise<ScheduledMessageResult> {
  let args: ScheduledMessageArgs;
  try {
    args = (typeof functionArgs === 'string' ? JSON.parse(functionArgs) : functionArgs) as ScheduledMessageArgs;
  } catch {
    return {
      status: 'error',
      message: 'unparseable arguments',
      speakToPatient: 'I could not set that up. Let me note it for your care team instead.',
    };
  }

  const validation = validateScheduledMessage(args);
  if (!validation.ok) {
    logger.warn('Rejected scheduled message', { patientId, error: validation.error });
    return { status: 'error', message: validation.error, speakToPatient: validation.speakToPatient };
  }

  const scheduledAt = parseSuggestedDate(
    typeof args.scheduledAt === 'string' ? args.scheduledAt : ''
  );
  if (!scheduledAt || Number.isNaN(scheduledAt.getTime())) {
    return {
      status: 'error',
      message: 'could not resolve scheduledAt',
      speakToPatient: 'I did not catch a clear time for that. What day and time would work for you?',
    };
  }

  const now = Date.now();
  if (scheduledAt.getTime() <= now) {
    return {
      status: 'error',
      message: 'scheduledAt is in the past',
      speakToPatient: 'That time has already passed — when would you like me to send it?',
    };
  }
  if (scheduledAt.getTime() - now > MAX_SCHEDULE_HORIZON_DAYS * 24 * 60 * 60 * 1000) {
    return {
      status: 'error',
      message: `scheduledAt is beyond ${MAX_SCHEDULE_HORIZON_DAYS} days`,
      speakToPatient: 'That is further out than I can set a reminder for. Could we pick a sooner time?',
    };
  }

  try {
    if (options?.allowAdHocProtocolCreation === false) {
      const active = await patientProtocolRepository.findActiveByPatientId(patientId);
      if (active.length === 0) {
        logger.warn('Refusing to auto-create an ad-hoc protocol for a scheduled message', {
          patientId,
        });
        return {
          status: 'error',
          message: 'no active protocol and ad-hoc creation is disabled',
          speakToPatient:
            'I could not set that reminder up. I will note it for your care team instead.',
        };
      }
    }

    const protocol = await patientProtocolRepository.ensureAdHocProtocol(patientId);
    const touchpoint = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
      channel: 'sms',
      scheduledAt,
      purpose: validation.purpose,
      messageTemplate: validation.messageBody,
    });

    logger.info('Scheduled patient message from voice call', {
      patientId,
      touchpointId: touchpoint.id,
      purpose: validation.purpose,
      scheduledAt: scheduledAt.toISOString(),
      bodyChars: validation.messageBody.length,
    });

    return {
      status: 'success',
      scheduledAt: scheduledAt.toISOString(),
      touchpointId: touchpoint.id,
      speakToPatient: 'Done — I have set that text to go out then.',
    };
  } catch (error) {
    // An admin stopped all outreach for this patient (0123): say so plainly and
    // promise nothing, rather than the generic "I will note it" line below.
    if (isPatientOutreachStoppedError(error)) {
      logger.warn('Refused to schedule a patient message: outreach stopped for patient', { patientId });
      return {
        status: 'error',
        message: 'patient_outreach_stopped',
        speakToPatient: "I can't set up reminder texts for you right now.",
      };
    }
    logger.error('Failed to schedule patient message', error, { patientId });
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'unknown error',
      speakToPatient:
        'I could not set that reminder up just now. I will note it for your care team instead.',
    };
  }
}
