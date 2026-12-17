/**
 * Follow-up requirement state machine (FEATURE_ED_TRANSITIONS, off by default).
 *
 * A discharge requirement begins unbooked, may be booked, and eventually
 * records whether the visit happened. Rebooking deliberately returns a missed
 * or booked requirement to unbooked so routing may run again.
 *
 * THE ONE WRITER. `followup_requirements.status` is written only here, through
 * `transitionRequirementState` (allowed-edge matrix + compare-and-set). Nothing
 * else may call `followupRequirementRepository.setStatus`.
 *
 *   unbooked ──► booked ──► attended
 *      │           ├──────► missed ──► unbooked   (rebook starts)
 *      │           ├──────► cancelled
 *      │           └──────► unbooked              (reschedule starts)
 *      ├──────────► waived
 *      └──────────► cancelled
 *
 * Booking creates `unbooked → booked`; attendance reconciliation creates
 * `booked → attended|missed`; care-team decisions waive or cancel; and a
 * reschedule/rebook starts the allowed return to `unbooked`. Those return edges
 * clear booking links and `routedAt`, while preserving the routing decision and
 * annotating the prior status for auditability.
 */
import { createLogger } from '../../common/src/logger';
/**
 * TYPE-ONLY at module scope; the value is loaded lazily inside the single
 * writer. The repository module reaches the Drizzle client at import time and
 * logs "DATABASE_URL is not set" in any process without a database — including
 * the pure ED episode simulation, which imports only the pure edge matrix
 * (`FOLLOWUP_REQUIREMENT_EDGES` / `canTransitionRequirement`) from this file.
 */
import type { followupRequirementRepository } from '../../storage/src/repositories/followup-requirement-repository';
import type {
  FollowupRequirement,
  FollowupRequirementBookedBy,
  FollowupRequirementStatus,
  NewFollowupRequirement,
} from '../../storage/src/schema';

const logger = createLogger('followup-requirement-state');

/** The real repository, resolved on first use (see the import note above). */
async function requirementRepository(): Promise<typeof followupRequirementRepository> {
  const module = await import('../../storage/src/repositories/followup-requirement-repository');
  return module.followupRequirementRepository;
}

export const FOLLOWUP_REQUIREMENT_EDGES: Record<
  FollowupRequirementStatus,
  FollowupRequirementStatus[]
> = {
  unbooked: ['booked', 'waived', 'cancelled'],
  booked: ['attended', 'missed', 'cancelled', 'unbooked'],
  missed: ['unbooked'],
  attended: [],
  waived: [],
  cancelled: [],
};

export function canTransitionRequirement(
  from: FollowupRequirementStatus,
  to: FollowupRequirementStatus
): boolean {
  return FOLLOWUP_REQUIREMENT_EDGES[from].includes(to);
}

export type TransitionRequirementResult =
  | { ok: true; requirement: FollowupRequirement }
  | { ok: false; reason: 'not_found' | 'illegal_edge' | 'stale' };

/** The single compare-and-set writer of `followup_requirements.status`. */
export async function transitionRequirementState(
  requirementId: string,
  to: FollowupRequirementStatus,
  opts?: {
    bookedBy?: string;
    scheduledAppointmentId?: string;
    appointmentFollowupId?: string;
    coordinatorRequestId?: string;
    reason?: string;
    at?: Date;
  }
): Promise<TransitionRequirementResult> {
  const repository = await requirementRepository();
  const row = await repository.getById(requirementId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.status === to) return { ok: true, requirement: row };

  if (!canTransitionRequirement(row.status, to)) {
    logger.warn('Rejected follow-up requirement transition', {
      requirementId,
      from: row.status,
      to,
    });
    return { ok: false, reason: 'illegal_edge' };
  }

  const at = opts?.at ?? new Date();
  const patch: Partial<NewFollowupRequirement> = {};
  if (to === 'unbooked' && (row.status === 'booked' || row.status === 'missed')) {
    const existingRouting =
      row.routing && typeof row.routing === 'object' && !Array.isArray(row.routing)
        ? row.routing
        : {};
    Object.assign(patch, {
      bookedBy: null,
      scheduledAppointmentId: null,
      appointmentFollowupId: null,
      routedAt: null,
      routing: {
        ...existingRouting,
        previous: {
          status: row.status,
          at: at.toISOString(),
          ...(opts?.reason ? { reason: opts.reason } : {}),
        },
      },
    });
  } else {
    if (opts?.bookedBy !== undefined) {
      patch.bookedBy = opts.bookedBy as FollowupRequirementBookedBy;
    }
    if (opts?.scheduledAppointmentId !== undefined) {
      patch.scheduledAppointmentId = opts.scheduledAppointmentId;
    }
    if (opts?.appointmentFollowupId !== undefined) {
      patch.appointmentFollowupId = opts.appointmentFollowupId;
    }
    if (opts?.coordinatorRequestId !== undefined) {
      patch.coordinatorRequestId = opts.coordinatorRequestId;
    }
  }

  const updated = await repository.setStatus(requirementId, to, {
    expectedFrom: row.status,
    patch,
    at,
  });
  if (!updated) return { ok: false, reason: 'stale' };

  logger.info('Follow-up requirement transitioned', {
    callflowEvent: 'followup.requirement.transition',
    requirementId,
    patientId: updated.patientId,
    from: row.status,
    to,
  });
  return { ok: true, requirement: updated };
}
