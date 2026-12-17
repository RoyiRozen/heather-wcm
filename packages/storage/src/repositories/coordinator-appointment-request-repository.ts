/**
 * Coordinator/navigator appointment booking requests (0102,
 * FEATURE_COORDINATOR_BOOKING).
 *
 * One row drives one booking: created when Heather captures a patient's
 * availability on a check-in call, advanced by the placement sweep + the voice
 * bridge outcome. Statuses:
 *   awaiting_call  → captured, waiting for the sweep to place the coordinator call
 *   calling        → a call is in flight (or scheduled for a retry / clinic hours)
 *   booked         → coordinator booked a slot (scheduled_appointments row linked)
 *   offered        → slots offered but not auto-booked (care team follows up)
 *   unreachable    → retry ladder exhausted
 *   cancelled      → superseded / withdrawn
 *
 * Terminal statuses: booked, cancelled. `unreachable` and `offered` are
 * non-terminal for display but not re-swept.
 */
import { and, desc, eq, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import {
  db,
  coordinatorAppointmentRequests,
  type CoordinatorAppointmentRequest,
  type NewCoordinatorAppointmentRequest,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('coordinator-appointment-request-repository');

/**
 * How long after a dial a 'calling' request may still be on the line (calls are
 * capped well under this). An outreach stop leaves such a row to finish.
 */
export const LIVE_CALL_WINDOW_MS = 45 * 60_000;

/** Statuses that mean "no further automated action" — a new request can be created. */
export const COORDINATOR_REQUEST_TERMINAL_STATUSES = ['booked', 'cancelled', 'unreachable', 'offered'] as const;

class CoordinatorAppointmentRequestRepository {
  async create(data: NewCoordinatorAppointmentRequest): Promise<CoordinatorAppointmentRequest> {
    logger.info('Creating coordinator appointment request', { patientId: data.patientId, status: data.status });
    const [row] = await db.insert(coordinatorAppointmentRequests).values(data).returning();
    return row;
  }

  async findById(id: string): Promise<CoordinatorAppointmentRequest | undefined> {
    const [row] = await db
      .select()
      .from(coordinatorAppointmentRequests)
      .where(eq(coordinatorAppointmentRequests.id, id))
      .limit(1);
    return row;
  }

  /** The newest request of any status for a patient (for display on the card). */
  async findLatestForPatient(patientId: string): Promise<CoordinatorAppointmentRequest | undefined> {
    const [row] = await db
      .select()
      .from(coordinatorAppointmentRequests)
      .where(eq(coordinatorAppointmentRequests.patientId, patientId))
      .orderBy(desc(coordinatorAppointmentRequests.createdAt))
      .limit(1);
    return row;
  }

  /**
   * The newest still-in-progress BOOKING request for a patient (awaiting_call |
   * calling), used to avoid creating a duplicate while one is already working.
   * Booking only: pharmacy / transport / care-loop errand rows are separate
   * calls and must never have a patient's availability written onto them.
   */
  async findActiveForPatient(patientId: string): Promise<CoordinatorAppointmentRequest | undefined> {
    const [row] = await db
      .select()
      .from(coordinatorAppointmentRequests)
      .where(
        and(
          eq(coordinatorAppointmentRequests.patientId, patientId),
          eq(coordinatorAppointmentRequests.callKind, 'booking'),
          inArray(coordinatorAppointmentRequests.status, ['awaiting_call', 'calling'])
        )
      )
      .orderBy(desc(coordinatorAppointmentRequests.createdAt))
      .limit(1);
    return row;
  }

  /**
   * Requests the placement sweep should try now: awaiting_call | calling, with a
   * scheduled_for that is null (place immediately) or already due.
   */
  async findDueForPlacement(now: Date, limit = 25): Promise<CoordinatorAppointmentRequest[]> {
    return db
      .select()
      .from(coordinatorAppointmentRequests)
      .where(
        and(
          inArray(coordinatorAppointmentRequests.status, ['awaiting_call', 'calling']),
          or(
            isNull(coordinatorAppointmentRequests.scheduledFor),
            lte(coordinatorAppointmentRequests.scheduledFor, now)
          )
        )
      )
      .orderBy(coordinatorAppointmentRequests.scheduledFor)
      .limit(limit);
  }

  /**
   * "Stop all outreach" for one patient (0123): every request the sweep could
   * still dial is cancelled, every call kind (booking, pharmacy, transport,
   * care-loop errands). A 'calling' row dialed in the last LIVE_CALL_WINDOW_MS
   * may still be on the line, so it is left to finish: its outcome handler
   * records what happened (a booking made on it is real), and a retry it arms
   * is refused at dial time while the stop is open, which cancels the row then.
   */
  async cancelOpenForPatient(patientId: string, now = new Date()): Promise<number> {
    const liveSince = new Date(now.getTime() - LIVE_CALL_WINDOW_MS);
    const rows = await db
      .update(coordinatorAppointmentRequests)
      .set({ status: 'cancelled', updatedAt: now })
      .where(
        and(
          eq(coordinatorAppointmentRequests.patientId, patientId),
          or(
            inArray(coordinatorAppointmentRequests.status, ['awaiting_call', 'awaiting_availability']),
            and(
              eq(coordinatorAppointmentRequests.status, 'calling'),
              or(
                isNull(coordinatorAppointmentRequests.lastAttemptAt),
                lt(coordinatorAppointmentRequests.lastAttemptAt, liveSince)
              )
            )
          )
        )
      )
      .returning({ id: coordinatorAppointmentRequests.id });
    if (rows.length > 0) {
      logger.info('Cancelled open coordinator requests (outreach stopped)', { patientId, count: rows.length });
    }
    return rows.length;
  }

  /**
   * Compare-and-set claim for ONE placement. Succeeds only while the row is
   * still placeable (awaiting_call | calling), due (scheduled_for null or
   * passed) and on the attempt count the caller read. Two sweeps running the
   * same pass (the Vercel cron and the in-process interval) therefore never
   * both dial one request: the loser gets undefined and skips.
   */
  async claimForPlacement(
    id: string,
    expectedAttempts: number,
    now: Date,
    data: Partial<NewCoordinatorAppointmentRequest>
  ): Promise<CoordinatorAppointmentRequest | undefined> {
    const [row] = await db
      .update(coordinatorAppointmentRequests)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(coordinatorAppointmentRequests.id, id),
          inArray(coordinatorAppointmentRequests.status, ['awaiting_call', 'calling']),
          eq(coordinatorAppointmentRequests.attempts, expectedAttempts),
          or(
            isNull(coordinatorAppointmentRequests.scheduledFor),
            lte(coordinatorAppointmentRequests.scheduledFor, now)
          )
        )
      )
      .returning();
    return row;
  }

  async update(
    id: string,
    data: Partial<NewCoordinatorAppointmentRequest>
  ): Promise<CoordinatorAppointmentRequest | undefined> {
    const [row] = await db
      .update(coordinatorAppointmentRequests)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(coordinatorAppointmentRequests.id, id))
      .returning();
    return row;
  }
}

export const coordinatorAppointmentRequestRepository = new CoordinatorAppointmentRequestRepository();
