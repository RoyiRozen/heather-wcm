/**
 * record_followup_appointment_status — Block 20 (2026-08-18).
 *
 * The in-ED session (and later ED calls) elicit the follow-up plan in the
 * patient's own words: booked | needs_booking | barrier. This tool makes that
 * DATA (appointment_status_history), one row per observation, so the funnel
 * needs_booking → booked-by-day-7 is computable. Never marks booked unless the
 * model says the patient's words affirm an appointment exists (the prompt's
 * rule); this tool only records what the model passes.
 */
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import {
  APPOINTMENT_STATUSES,
  APPOINTMENT_BARRIER_REASONS,
  appointmentStatusHistoryRepository,
  type AppointmentStatus,
  type AppointmentBarrierReason,
} from '../../storage/src/repositories/appointment-status-history-repository';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';
import { followupRequirementRepository } from '../../storage/src/repositories/followup-requirement-repository';
import { createLogger } from '../../common/src/logger';
import { isFeatureEnabled } from '../../../apps/api/src/lib/feature-flags';
import { onAppointmentStatusObservation } from './appointment-followup';
import { transitionRequirementState } from './followup-requirement-state';
import { isEdEpisodeTrackingEnabled } from './heather-actions';
import { logHeatherAction } from './heather-action-sites';

const logger = createLogger('appointment-status-tool');
export const APPOINTMENT_STATUS_TOOL_NAME = 'record_followup_appointment_status';

const APPOINTMENT_TYPES = [
  'pcp',
  'specialist',
  'ed_recheck',
  'imaging',
  'lab',
  'wound_check',
  'other',
] as const;
/**
 * FEATURE_ED_EPISODE_TRACKING: the WCM ED study also tracks virtual urgent care
 * and ED sports medicine. A separate list so the transitions-lane schema stays
 * byte-identical (pinned by appointment-status-tool-schema.test.ts).
 */
const TRACKING_APPOINTMENT_TYPES = [
  ...APPOINTMENT_TYPES.filter((t) => t !== 'other'),
  'virtual_urgent_care',
  'ed_sports_med',
  'other',
] as const;
type AppointmentType = (typeof TRACKING_APPOINTMENT_TYPES)[number];

/**
 * The tool schema.
 *
 * A TOOL SCHEMA IS PART OF THE PROMPT: every property and description here is
 * text the model reads on every call that is advertised this tool. This tool is
 * advertised on HF check-ins too (FEATURE_APPOINTMENT_LOOP /
 * FEATURE_APPOINTMENT_FOLLOWUP, see `buildRealtimeTools`) and on the WCM study
 * ED arms, so the ED transitions lane's two extra properties
 * (`appointmentType`, `specialty`) must NOT appear by default. They are added
 * only when the caller says the call is on the transitions lane, which
 * `buildRealtimeTools` only does with FEATURE_ED_TRANSITIONS on AND an
 * ED-discharge call AND `edTransitionsLane`.
 *
 * With no options — every pre-existing caller, the global SMS/web list included
 * — the returned schema is byte-identical to the pre-branch one.
 */
export function getAppointmentStatusTool(
  options: { edTransitionsLane?: boolean; edEpisodeTracking?: boolean } = {}
): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: APPOINTMENT_STATUS_TOOL_NAME,
      description:
        "Record the patient's follow-up appointment status in THEIR words. Booking: booked (they affirm an appointment exists), needs_booking (none yet, no obstacle named), or barrier (something is in the way — say what). Attendance (on a call AFTER an appointment date): attended (they made it) or no_show (they did not go — capture why in barrierReason/detail). Call once per call when the plan or attendance is discussed; call again if it changes.",
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: [...APPOINTMENT_STATUSES.filter((s) => s !== 'unknown')], description: 'booked | needs_booking | barrier | attended | no_show' },
          barrierReason: { type: 'string', enum: [...APPOINTMENT_BARRIER_REASONS], description: 'The obstacle. Required with status=barrier; use with status=no_show to say why they missed it.' },
          detail: { type: 'string', description: 'Short note in plain words (e.g. "cardiology on the 24th at 2pm", "no ride to the clinic", "forgot it was today"). Optional.' },
          ...(options.edTransitionsLane === true || options.edEpisodeTracking === true
            ? {
                appointmentType: {
                  type: 'string',
                  enum: options.edTransitionsLane === true ? [...APPOINTMENT_TYPES] : [...TRACKING_APPOINTMENT_TYPES],
                  description: 'The kind of follow-up visit, when known.',
                },
                specialty: { type: 'string', description: 'Specialty, e.g. cardiology, when appointmentType is specialist.' },
              }
            : {}),
        },
        required: ['status'],
      },
    },
  };
}

/** ED lane needs_booking result (ED_SESSION_FIX_PLAN_2026-09-28 P0-4 step 5). */
export const ED_NEEDS_BOOKING_MESSAGE =
  'Recorded. If they plan to book it themselves, affirm that and the timeframe from their paperwork. Do not say the care team will book it.';

export type AppointmentStatusToolResult = { status: 'recorded' | 'error'; recorded?: AppointmentStatus; message: string };

export function parseAppointmentStatusArgs(functionArgs: string | object): {
  status: AppointmentStatus;
  barrierReason: AppointmentBarrierReason | null;
  detail: string | null;
  appointmentType?: AppointmentType;
  specialty?: string;
} | { error: string } {
  const args: any = typeof functionArgs === 'string' ? JSON.parse(functionArgs || '{}') : functionArgs ?? {};
  if (!APPOINTMENT_STATUSES.includes(args.status) || args.status === 'unknown') {
    return { error: 'status must be booked, needs_booking, barrier, attended, or no_show' };
  }
  // A reason is meaningful for a barrier (required) and for a no_show (optional).
  const acceptsReason = args.status === 'barrier' || args.status === 'no_show';
  const barrierReason = acceptsReason && APPOINTMENT_BARRIER_REASONS.includes(args.barrierReason) ? args.barrierReason : null;
  if (args.status === 'barrier' && !barrierReason) return { error: 'barrier needs a barrierReason (transportation, timing, cost, no_provider, phone_access, insurance, other)' };
  const detail = typeof args.detail === 'string' && args.detail.trim() ? args.detail.trim().slice(0, 200) : null;
  if (args.appointmentType !== undefined && !(TRACKING_APPOINTMENT_TYPES as readonly string[]).includes(args.appointmentType)) {
    return { error: 'appointmentType must be pcp, specialist, ed_recheck, imaging, lab, wound_check, virtual_urgent_care, ed_sports_med, or other' };
  }
  const appointmentType = args.appointmentType as AppointmentType | undefined;
  const specialty = typeof args.specialty === 'string' && args.specialty.trim()
    ? args.specialty.trim().slice(0, 60)
    : undefined;
  return { status: args.status, barrierReason, detail, appointmentType, specialty };
}

export async function processAppointmentStatusToolCall(
  patientId: string,
  functionArgs: string | object,
  options: {
    transcriptId?: string;
    source?: string;
    raiseCareTeamTask?: boolean;
    channel?: 'sms' | 'call';
    /**
     * Is this conversation on the ED TRANSITIONS LANE?
     *
     * NOT "is this an ED call": the IRB-frozen WCM study arms also run ED
     * discharge calls, and a study call must never create a follow-up
     * requirement, even in an org that flipped FEATURE_ED_TRANSITIONS. Callers
     * compute it once per conversation/turn with
     * `isEdTransitionsConversation`, which reads the flag BEFORE any lane
     * lookup so the HF hot path is unchanged with the flag off.
     *
     * Undefined/false means "no requirement work", which is why every
     * pre-existing caller keeps today's behavior exactly.
     */
    edTransitionsLane?: boolean;
    /**
     * FEATURE_ED_EPISODE_TRACKING (pilot-allowed): the caller established this
     * is an ED patient in a tracking org. Same requirement sync as the
     * transitions lane, plus attendance, without switching that lane on.
     */
    edEpisodeTracking?: boolean;
    /**
     * The call's voice lane (Sept 28, 2026). 'ed_discharge' changes ONE
     * message: needs_booking no longer promises that the care team will book
     * it (HF wording), because on an ED call the patient usually books it
     * themselves. Omitted = today's messages, byte for byte (every HF caller).
     * The data written and the care-team pending item are unchanged.
     */
    lane?: 'ed_discharge';
  } = {}
): Promise<AppointmentStatusToolResult> {
  const parsed = parseAppointmentStatusArgs(functionArgs);
  if ('error' in parsed) return { status: 'error', message: parsed.error };
  if (!patientId) throw new Error('Missing patientId for record_followup_appointment_status');
  await appointmentStatusHistoryRepository.record({
    patientId,
    transcriptId: options.transcriptId ?? null,
    status: parsed.status,
    barrierReason: parsed.barrierReason,
    detail: parsed.detail,
    source: options.source ?? 'voice_tool',
  });
  logger.info('Follow-up appointment status recorded', {
    callflowEvent: 'appointments.status.recorded',
    patientId,
    status: parsed.status,
    barrierReason: parsed.barrierReason,
  });

  // Appointment follow-up loop (FEATURE_APPOINTMENT_FOLLOWUP; no-op when off):
  // attended / no_show closes the patient's open loop, and a barrier on an
  // upcoming appointment flags it at-risk. When a loop absorbs the observation
  // it raises its own single care-team item, so the generic booking task below
  // is skipped rather than telling the care team twice.
  const absorbedByLoop = await onAppointmentStatusObservation({
    patientId,
    status: parsed.status,
    barrierReason: parsed.barrierReason,
    detail: parsed.detail,
    channel: options.channel ?? 'call',
  });

  // ED transitions (dark): keep the patient's booking answer and their open
  // follow-up requirements in step. Gated on the LANE, not on "an ED call" —
  // the caller already read the flag before doing any lane lookup, and the
  // flag is re-read here so a stale `true` can never write with the flag off.
  const trackingOn = options.edEpisodeTracking === true && isEdEpisodeTrackingEnabled();
  if ((options.edTransitionsLane === true && isFeatureEnabled('FEATURE_ED_TRANSITIONS')) || trackingOn) {
    try {
      const openRequirements = await followupRequirementRepository.listOpenForPatient(patientId);
      // Plan 3.3: Heather confirmed status on this contact.
      if (trackingOn) await followupRequirementRepository.touchCheckedForPatient(patientId).catch(() => undefined);
      if (trackingOn && (parsed.status === 'attended' || parsed.status === 'no_show')) {
        const booked = (await followupRequirementRepository.listForPatient(patientId)).filter(
          (r) =>
            r.status === 'booked' &&
            (!parsed.appointmentType || r.requirementType === parsed.appointmentType) &&
            (!parsed.specialty || r.specialty === parsed.specialty)
        );
        if (booked.length === 1) {
          await transitionRequirementState(booked[0].id, parsed.status === 'attended' ? 'attended' : 'missed');
        }
      }
      if (parsed.status === 'needs_booking' || parsed.status === 'barrier') {
        const hasMatch = parsed.appointmentType
          ? openRequirements.some(
              (requirement) => requirement.requirementType === parsed.appointmentType
            )
          : openRequirements.length > 0;
        if (!hasMatch) {
          const created = await followupRequirementRepository.create({
            patientId,
            requirementType: parsed.appointmentType ?? 'pcp',
            specialty: parsed.specialty ?? null,
            source: 'heather',
            status: 'unbooked',
          });
          // heather-action: found — an unbooked follow-up (or a barrier in the
          // way of one) is a finding worth acting on. The patient's own words
          // stay on the status-history row; the ledger records the shape only.
          // Fire-and-forget: this is a live voice/SMS tool result and the
          // ledger must not spend its latency budget. `logHeatherAction`
          // resolves rather than rejecting, so the `void` is safe.
          void logHeatherAction({
            patientId,
            transcriptId: options.transcriptId ?? null,
            kind: 'found',
            summary:
              parsed.status === 'barrier'
                ? `Found a barrier to booking the ${parsed.appointmentType ?? 'follow-up'} visit: ${parsed.barrierReason}.`
                : `Found that the ${parsed.appointmentType ?? 'follow-up'} visit is not booked yet.`,
            ...(created?.id
              ? { refType: 'followup_requirement' as const, refId: created.id }
              : {}),
            outcome: 'done',
            verification: 'patient said so in their own words',
          });
        }
      } else if (parsed.status === 'booked') {
        const matchingRequirements =
          parsed.appointmentType || parsed.specialty
            ? openRequirements.filter(
                (requirement) =>
                  (!parsed.appointmentType ||
                    requirement.requirementType === parsed.appointmentType) &&
                  (!parsed.specialty || requirement.specialty === parsed.specialty)
              )
            : openRequirements;
        if (matchingRequirements.length === 1) {
          await transitionRequirementState(matchingRequirements[0].id, 'booked', {
            bookedBy: 'patient_self',
          });
          // heather-action: confirmed — the patient affirmed an appointment
          // exists, which is what closed the requirement. The date they gave
          // stays on the status-history row and is not copied here.
          // Fire-and-forget — see the `found` action above.
          void logHeatherAction({
            patientId,
            transcriptId: options.transcriptId ?? null,
            kind: 'confirmed',
            summary: 'Confirmed with the patient that the follow-up appointment is booked.',
            refType: 'followup_requirement',
            refId: matchingRequirements[0].id,
            outcome: 'pending_verification',
            verification: 'patient reported the booking; attendance is not yet verified',
          });
        }
      }
    } catch (error) {
      logger.error('Failed to sync ED follow-up requirement from appointment status', error, {
        patientId,
        status: parsed.status,
      });
    }
  }

  // Appointment loop (FEATURE_APPOINTMENT_LOOP, gated by the caller): a
  // needs_booking / barrier observation hands the booking to the care team as a
  // single open 'appointment' pending item. Deduped so repeated calls in one or
  // across sessions never pile up duplicates. Best-effort: a failure here must
  // not fail the tool call the patient is waiting on.
  if (options.raiseCareTeamTask && !absorbedByLoop && (parsed.status === 'needs_booking' || parsed.status === 'barrier')) {
    try {
      const existing = await pendingItemRepository.findByPatientIdAndType(patientId, 'appointment');
      const hasOpen = existing.some((item) => item.status === 'pending' || item.status === 'overdue');
      if (!hasOpen) {
        const description =
          parsed.status === 'barrier'
            ? `Follow-up appointment needs booking — barrier: ${parsed.barrierReason}${parsed.detail ? ` (${parsed.detail})` : ''}`
            : `Follow-up appointment needs booking${parsed.detail ? ` — ${parsed.detail}` : ''}`;
        await pendingItemRepository.create({
          patientId,
          itemType: 'appointment',
          description,
          status: 'pending',
          source: 'call',
          resolutionOwner: 'care_team',
          requiresPatientAction: false,
        });
        logger.info('Raised care-team appointment booking task', {
          callflowEvent: 'appointments.booking.task_raised',
          patientId,
          status: parsed.status,
          barrierReason: parsed.barrierReason,
        });
      }
    } catch (error) {
      logger.error('Failed to raise care-team appointment booking task', error, { patientId });
    }
  }

  const message = (() => {
    switch (parsed.status) {
      case 'booked':
        return 'Recorded: appointment booked.';
      case 'needs_booking':
        return options.lane === 'ed_discharge'
          ? ED_NEEDS_BOOKING_MESSAGE
          : 'Recorded: needs booking. Tell them the care team will set it up; do not book it yourself or tell them to call and book it.';
      case 'attended':
        return 'Recorded: attended. Acknowledge warmly and move on.';
      case 'no_show':
        return `Recorded: did not attend${parsed.barrierReason ? ` (${parsed.barrierReason})` : ''}. Acknowledge without judgment; the care team will see it. Do not book a new one yourself.`;
      case 'barrier':
      default:
        return `Recorded: barrier (${parsed.barrierReason}). Tell them the care team will help; do not solve it clinically.`;
    }
  })();

  return {
    status: 'recorded',
    recorded: parsed.status,
    message,
  };
}
