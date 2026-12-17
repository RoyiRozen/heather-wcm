/**
 * Discharge follow-up requirement storage (0105, FEATURE_ED_TRANSITIONS).
 *
 * `status` must be changed only through
 * packages/triage/src/followup-requirement-state.ts (the single writer: edge
 * matrix + compare-and-set) — never call `setStatus` from anywhere else.
 */
import { and, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import {
  db,
  followupRequirements,
  patients,
  type FollowupRequirement,
  type FollowupRequirementBookedBy,
  type FollowupRequirementStatus,
  type NewFollowupRequirement,
} from '../db';

class FollowupRequirementRepository {
  /**
   * Idempotent discharge extraction. A later pass may fill information the
   * first pass missed, but it never replaces a known value or moves status.
   */
  async upsertFromDischarge(
    data: NewFollowupRequirement
  ): Promise<{ row: FollowupRequirement; created: boolean }> {
    const specialtyPredicate =
      data.specialty == null
        ? isNull(followupRequirements.specialty)
        : eq(followupRequirements.specialty, data.specialty);
    const [existing] = await db
      .select()
      .from(followupRequirements)
      .where(
        and(
          eq(followupRequirements.patientId, data.patientId),
          eq(followupRequirements.requirementType, data.requirementType),
          specialtyPredicate
        )
      )
      .limit(1);

    if (!existing) {
      const [inserted] = await db.insert(followupRequirements).values(data).returning();
      return { row: inserted, created: true };
    }

    const patch: Partial<NewFollowupRequirement> = {};
    if (existing.providerName == null && data.providerName != null)
      patch.providerName = data.providerName;
    if (existing.dueBy == null && data.dueBy != null) patch.dueBy = data.dueBy;
    if (existing.windowLabel == null && data.windowLabel != null)
      patch.windowLabel = data.windowLabel;
    if (existing.bookedBy == null && data.bookedBy != null) patch.bookedBy = data.bookedBy;
    if (existing.scheduledAppointmentId == null && data.scheduledAppointmentId != null) {
      patch.scheduledAppointmentId = data.scheduledAppointmentId;
    }
    if (existing.appointmentFollowupId == null && data.appointmentFollowupId != null) {
      patch.appointmentFollowupId = data.appointmentFollowupId;
    }
    if (existing.coordinatorRequestId == null && data.coordinatorRequestId != null) {
      patch.coordinatorRequestId = data.coordinatorRequestId;
    }
    if (existing.routing == null && data.routing != null) patch.routing = data.routing;
    if (existing.routedAt == null && data.routedAt != null) patch.routedAt = data.routedAt;

    if (Object.keys(patch).length === 0) return { row: existing, created: false };
    const [updated] = await db
      .update(followupRequirements)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(followupRequirements.id, existing.id))
      .returning();
    return { row: updated, created: false };
  }

  async getById(id: string): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .select()
      .from(followupRequirements)
      .where(eq(followupRequirements.id, id))
      .limit(1);
    return row;
  }

  async listForPatient(patientId: string): Promise<FollowupRequirement[]> {
    return db
      .select()
      .from(followupRequirements)
      .where(eq(followupRequirements.patientId, patientId))
      .orderBy(followupRequirements.createdAt);
  }

  /** Requirements identified in [start, end), with the shared org-scope semantics. */
  async findCreatedInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<FollowupRequirement[]> {
    const conditions = [
      gte(followupRequirements.createdAt, params.start),
      lt(followupRequirements.createdAt, params.end),
    ];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            followupRequirements.patientId,
            db
              .select({ id: patients.id })
              .from(patients)
              .where(inArray(patients.organizationId, params.organizationIds))
          )
        );
      }
    }
    return db
      .select()
      .from(followupRequirements)
      .where(and(...conditions))
      .orderBy(followupRequirements.createdAt);
  }

  /**
   * Study export (FEATURE_ED_EPISODE_TRACKING): every requirement created since
   * `since`, org-scoped (null = all orgs, [] = none), with just enough of the
   * patient row for the caller to keep ED patients only. No names.
   */
  async listForStudyExport(params: { since?: Date; organizationIds: string[] | null }): Promise<
    Array<FollowupRequirement & { patientEdDiagnosis: string | null; patientConditionRoute: string | null }>
  > {
    if (params.organizationIds && params.organizationIds.length === 0) return [];
    const conditions = [];
    if (params.since) conditions.push(gte(followupRequirements.createdAt, params.since));
    if (params.organizationIds) conditions.push(inArray(patients.organizationId, params.organizationIds));
    const rows = await db
      .select({
        requirement: followupRequirements,
        edDiagnosis: patients.edDiagnosis,
        conditionRoute: patients.conditionRoute,
      })
      .from(followupRequirements)
      .innerJoin(patients, eq(followupRequirements.patientId, patients.id))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(followupRequirements.createdAt);
    return rows.map((r) => ({
      ...r.requirement,
      patientEdDiagnosis: r.edDiagnosis ?? null,
      patientConditionRoute: r.conditionRoute ?? null,
    }));
  }

  /** Plan 3.3: stamp every open requirement as checked with the patient now. */
  async touchCheckedForPatient(patientId: string, at: Date = new Date()): Promise<void> {
    await db
      .update(followupRequirements)
      .set({ lastCheckedAt: at })
      .where(
        and(
          eq(followupRequirements.patientId, patientId),
          inArray(followupRequirements.status, ['unbooked', 'booked'])
        )
      );
  }

  async listOpenForPatient(patientId: string): Promise<FollowupRequirement[]> {
    return db
      .select()
      .from(followupRequirements)
      .where(
        and(
          eq(followupRequirements.patientId, patientId),
          inArray(followupRequirements.status, ['unbooked', 'booked'])
        )
      )
      .orderBy(followupRequirements.dueBy);
  }

  async listDuePastBy(now: Date): Promise<FollowupRequirement[]> {
    return db
      .select()
      .from(followupRequirements)
      .where(
        and(
          eq(followupRequirements.status, 'unbooked'),
          lt(followupRequirements.dueBy, now.toISOString().slice(0, 10))
        )
      )
      .orderBy(followupRequirements.dueBy);
  }

  async listUnrouted(patientId: string): Promise<FollowupRequirement[]> {
    return db
      .select()
      .from(followupRequirements)
      .where(
        and(
          eq(followupRequirements.patientId, patientId),
          inArray(followupRequirements.status, ['unbooked', 'booked']),
          isNull(followupRequirements.routedAt)
        )
      )
      .orderBy(followupRequirements.dueBy);
  }

  async findByAppointmentFollowupId(
    appointmentFollowupId: string
  ): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .select()
      .from(followupRequirements)
      .where(eq(followupRequirements.appointmentFollowupId, appointmentFollowupId))
      .limit(1);
    return row;
  }

  async findByScheduledAppointmentId(
    scheduledAppointmentId: string
  ): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .select()
      .from(followupRequirements)
      .where(eq(followupRequirements.scheduledAppointmentId, scheduledAppointmentId))
      .limit(1);
    return row;
  }

  async findByCoordinatorRequestId(
    coordinatorRequestId: string
  ): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .select()
      .from(followupRequirements)
      .where(eq(followupRequirements.coordinatorRequestId, coordinatorRequestId))
      .limit(1);
    return row;
  }

  /**
   * Compare-and-set status change. Returns the updated row, or undefined when
   * the row was no longer in `expectedFrom` (a concurrent writer won).
   * ONLY packages/triage/src/followup-requirement-state.ts may call this.
   */
  async setStatus(
    id: string,
    to: FollowupRequirementStatus,
    opts: {
      expectedFrom: FollowupRequirementStatus;
      patch?: Partial<NewFollowupRequirement>;
      at?: Date;
    }
  ): Promise<FollowupRequirement | undefined> {
    const at = opts.at ?? new Date();
    const [row] = await db
      .update(followupRequirements)
      .set({
        ...(opts.patch ?? {}),
        status: to,
        statusChangedAt: at,
        updatedAt: at,
      })
      .where(
        and(eq(followupRequirements.id, id), eq(followupRequirements.status, opts.expectedFrom))
      )
      .returning();
    return row;
  }

  /** Non-status booking fields only. */
  async attachBooking(
    id: string,
    patch: {
      bookedBy: string;
      scheduledAppointmentId?: string | null;
      appointmentFollowupId?: string | null;
      coordinatorRequestId?: string | null;
    }
  ): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .update(followupRequirements)
      .set({
        ...patch,
        bookedBy: patch.bookedBy as FollowupRequirementBookedBy,
        updatedAt: new Date(),
      })
      .where(eq(followupRequirements.id, id))
      .returning();
    return row;
  }

  /**
   * Link the coordinator request that is working this requirement, BEFORE any
   * booking exists. Deliberately narrower than `attachBooking`: it never writes
   * `bookedBy`, so `findByCoordinatorRequestId` resolves while the requirement
   * is still `unbooked`. Nullable-safe — clearing the link is allowed.
   */
  async attachCoordinatorRequest(
    id: string,
    coordinatorRequestId: string | null
  ): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .update(followupRequirements)
      .set({ coordinatorRequestId, updatedAt: new Date() })
      .where(eq(followupRequirements.id, id))
      .returning();
    return row;
  }

  /**
   * `routedAt` is nullable so a requirement that was reopened (the state
   * machine clears `routedAt` so routing runs again) can still have its routing
   * record annotated — e.g. the miss counter — without re-marking it routed.
   */
  async setRouting(
    id: string,
    routing: unknown,
    routedAt: Date | null
  ): Promise<FollowupRequirement | undefined> {
    const [row] = await db
      .update(followupRequirements)
      .set({ routing: routing as Record<string, unknown>, routedAt, updatedAt: new Date() })
      .where(eq(followupRequirements.id, id))
      .returning();
    return row;
  }

  async create(data: NewFollowupRequirement): Promise<FollowupRequirement> {
    const [row] = await db.insert(followupRequirements).values(data).returning();
    return row;
  }
}

export const followupRequirementRepository = new FollowupRequirementRepository();
