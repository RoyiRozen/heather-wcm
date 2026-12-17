/**
 * record_appointment_availability — coordinator/navigator booking
 * (FEATURE_COORDINATOR_BOOKING, 2026-09-14).
 *
 * When a patient has no follow-up on the calendar, Heather probes them for the
 * days/times they are free (this week + next, morning/afternoon/evening) and
 * calls this tool with what they said. It captures that availability as a
 * coordinator_appointment_request in status 'awaiting_call'; after the call the
 * placement sweep dials the patient's coordinator to book it.
 *
 * One active request per patient: if one is already working (awaiting_call |
 * calling) the availability is updated in place rather than piling up duplicates.
 * The tool NEVER books anything and NEVER promises a specific time — it only
 * records the availability the coordinator call will work from.
 */
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { coordinatorAppointmentRequestRepository } from '../../storage/src/repositories/coordinator-appointment-request-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('appointment-availability-tool');
export const APPOINTMENT_AVAILABILITY_TOOL_NAME = 'record_appointment_availability';

export function getAppointmentAvailabilityTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: APPOINTMENT_AVAILABILITY_TOOL_NAME,
      description:
        "Record when the patient is FREE for a follow-up appointment, in their own words, so their care coordinator can book it. Call this after asking for their availability across this week and next (which days, and morning / afternoon / evening). Do NOT promise a specific time — tell them the coordinator will book it and text them the confirmation.",
      parameters: {
        type: 'object',
        properties: {
          availability: {
            type: 'string',
            description:
              'The patient\'s stated availability in plain language, e.g. "weekday mornings this week, and Tuesday or Thursday afternoon next week".',
          },
        },
        required: ['availability'],
      },
    },
  };
}

export interface AppointmentAvailabilityToolResult {
  /** 'skipped': an ED-lane patient — no coordinator request is opened (P0-4). */
  status: 'recorded' | 'skipped' | 'error';
  requestId?: string;
  message: string;
}

export function parseAppointmentAvailabilityArgs(
  functionArgs: string | object
): { availability: string } | { error: string } {
  const args: any = typeof functionArgs === 'string' ? JSON.parse(functionArgs || '{}') : functionArgs ?? {};
  const availability = typeof args.availability === 'string' ? args.availability.trim() : '';
  if (!availability) return { error: 'availability is required (the days/times the patient said they are free)' };
  return { availability: availability.slice(0, 400) };
}

export async function processAppointmentAvailabilityToolCall(
  patientId: string,
  functionArgs: string | object
): Promise<AppointmentAvailabilityToolResult> {
  const parsed = parseAppointmentAvailabilityArgs(functionArgs);
  if ('error' in parsed) return { status: 'error', message: parsed.error };
  if (!patientId) throw new Error('Missing patientId for record_appointment_availability');

  const patient = await patientRepository.findById(patientId).catch(() => undefined);
  const coordinatorPhone = patient?.coordinatorPhone ?? null;

  // ED transitions (FEATURE_ED_TRANSITIONS; no-op when off): routing may have
  // already opened a request at a specific destination and parked it on
  // 'awaiting_availability'. That status is deliberately outside
  // findActiveForPatient, so fill it FIRST — otherwise the next line would
  // open a second request and lose the routed destination.
  const { fillAwaitingAvailability } = await import(
    '../../../apps/api/src/lib/followup-routing-actions'
  );
  // Once filled it is 'awaiting_call', so the lookup below finds that same row
  // and updates it in place, keeping destinationPhone and requirementId.
  const filledRoutedRequest = await fillAwaitingAvailability(patientId, parsed.availability).catch(
    () => false
  );

  // P0-4 step 4 (Sept 28): the post-call coordinator dial is not for ED-lane
  // patients (they book their own follow-up), whatever surface called this
  // (the voice tool list already omits it on ED; SMS may not). The dark ED
  // transitions lane keeps its routed request (filled above). Flag-first
  // lane checks: an HF patient pays nothing new.
  if (!filledRoutedRequest && patient) {
    const { isEdPatientRecord } = await import('../../../apps/api/src/lib/ed-discharge-context');
    if (isEdPatientRecord(patient)) {
      const { isEdTransitionsConversation } = await import(
        '../../../apps/api/src/lib/ed-transitions-post-call'
      );
      if (!(await isEdTransitionsConversation(patientId))) {
        logger.info('Appointment availability not routed to a coordinator (ED lane)', {
          callflowEvent: 'coordinator_booking.availability.ed_lane_skipped',
          patientId,
        });
        return {
          status: 'skipped',
          message:
            'Not needed on this call: the patient books their own follow-up. Affirm their plan and the timeframe in their paperwork. Do not say anyone will call to book it, and do not promise a time.',
        };
      }
    }
  }

  // One active request per patient — update the availability in place if one is
  // already working, otherwise open a new one.
  const existing = await coordinatorAppointmentRequestRepository.findActiveForPatient(patientId);
  const row = existing
    ? await coordinatorAppointmentRequestRepository.update(existing.id, {
        availability: parsed.availability,
        coordinatorPhone: coordinatorPhone ?? existing.coordinatorPhone,
        // Re-arm placement in case the prior attempt had scheduled it out.
        status: 'awaiting_call',
        scheduledFor: null,
      })
    : await coordinatorAppointmentRequestRepository.create({
        patientId,
        coordinatorPhone,
        availability: parsed.availability,
        status: 'awaiting_call',
      });

  logger.info('Appointment availability captured', {
    callflowEvent: 'coordinator_booking.availability.captured',
    patientId,
    requestId: row?.id,
    hasCoordinatorPhone: Boolean(coordinatorPhone),
  });

  return {
    status: 'recorded',
    requestId: row?.id,
    message: coordinatorPhone
      ? 'Recorded. Tell the patient their coordinator will book it and text them the day and time; do not promise a specific time yourself.'
      : 'Recorded. Tell the patient the care team will arrange it and confirm the time; do not promise a specific time yourself.',
  };
}
