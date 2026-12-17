/**
 * Patient Protocol Repository
 * Database operations for patient protocol assignments and scheduled touchpoints
 */

import { randomUUID } from 'crypto';
import { eq, and, or, lte, lt, gte, desc, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  db,
  patientProtocols,
  scheduledProtocolTouchpoints,
  protocolTouchpoints,
  protocolTemplates,
  patients,
  interactionChecklists,
  type PatientProtocol,
  type NewPatientProtocol,
  type ScheduledProtocolTouchpoint,
  type NewScheduledProtocolTouchpoint,
  type ProtocolTouchpoint,
  type ProtocolTemplate,
  type Patient,
  type InteractionChecklist,
  type InteractionSeverity,
} from '../db';
import {
  buildPatientGraphDocument,
  buildScheduledTouchpointSnapshot,
  buildTemplateGraphDocument,
  computeNodeSortOrder,
  computeSameDayDeferral,
  computeScheduledAtForNode,
  enforceDailyCallCap,
  getTouchpointDefinition,
  normalizeGraphDocument,
  validateGraphDocument,
  type PatientProtocolGraphResponse,
  type ProtocolGraphDocument,
} from '../lib/protocol-graph';
import { DEFAULT_CALL_WINDOW, DEFAULT_PATIENT_TIMEZONE, localDayKey } from '../lib/local-time';
import { dependentRunsForOutcome, SKIPPED_DEPENDENCY_OUTCOME } from '../lib/dependent-resolution';
import type { EscalationRules } from '../schema';
import { getTcmProtocolRules } from '../lib/tcm';
import { assertPatientOutreachSchedulable } from '../lib/patient-outreach-stop';
import { withTelephonyOffSkip } from '../lib/telephony-off-touchpoints';
import { callRubricRepository } from './call-rubric-repository';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('patient-protocol-repository');

/**
 * Calls a patient may receive in one calendar day — the scheduled check-in, its
 * retries, and any callbacks combined. Enforced in addTouchpointToProtocol, the
 * one place a touchpoint is created.
 */
export const MAX_CALLS_PER_DAY = Number.parseInt(process.env.MAX_CALLS_PER_DAY || '4', 10);

/** Thrown when a call would push a patient past MAX_CALLS_PER_DAY. */
export class DailyCallLimitError extends Error {
  readonly code = 'DAILY_CALL_LIMIT_REACHED';
  constructor(
    readonly patientId: string,
    readonly scheduledAt: Date,
    readonly used: number
  ) {
    super(
      `Daily call limit reached: patient ${patientId} already has ${used} calls on ${scheduledAt.toDateString()} (limit ${MAX_CALLS_PER_DAY}).`
    );
    this.name = 'DailyCallLimitError';
  }
}

/**
 * Scope for the admin bulk protocol controls. Both fields optional and ANDed:
 * undefined organizationId = every org; protocolIds = only these protocols
 * (selective stop from the admin list; an empty array matches nothing).
 */
export interface BulkProtocolFilter {
  organizationId?: string;
  protocolIds?: string[];
}

/** One row of the admin "Protocol controls" patient list. */
export interface BulkControlProtocolRow {
  protocolId: string;
  status: 'active' | 'paused';
  startDate: Date;
  patientId: string;
  firstName: string | null;
  lastName: string | null;
  phone: string;
  organizationId: string | null;
  templateName: string;
  /** Unblocked, undispatched pending touchpoints left on this protocol. */
  pendingTouchpoints: number;
  /** Earliest pending touchpoint (what fires next), if any. */
  nextTouchpointAt: Date | null;
  nextTouchpointChannel: string | null;
}

/** What the admin console shows before a bulk pause / resume / cancel. */
export interface BulkProtocolSummary {
  /** Protocols with status 'active' (these DO fire calls/texts). */
  active: number;
  /** Protocols with status 'paused' (nothing fires until resumed). */
  paused: number;
  /** Unblocked, undispatched pending touchpoints on active protocols. */
  pendingTouchpoints: number;
}

// Doc 11 PR-2: patient-local scheduling + daily call cap, dark until enabled.
const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);
export function isProtocolSchedulingV2Enabled(): boolean {
  return TRUE_FLAG_VALUES.has(
    (process.env.FEATURE_PROTOCOL_SCHEDULING_V2 || '').trim().toLowerCase()
  );
}

// The safety-net cron only AUTO-dials touchpoints that came due recently. A
// touchpoint overdue by more than this window is treated as a stale/missed
// schedule and is skipped — so restarting the server (or a gap in the cron)
// never triggers a flurry of catch-up calls for old touchpoints. Genuinely
// scheduled calls are caught within a minute of their time, well inside this
// window. Manual "Call now" (findScheduledTouchpointWithDetails) bypasses it.
// Override with SCHEDULER_MAX_OVERDUE_MINUTES.
const MAX_OVERDUE_MINUTES = Math.max(1, Number(process.env.SCHEDULER_MAX_OVERDUE_MINUTES ?? '15'));
const MAX_OVERDUE_MS = MAX_OVERDUE_MINUTES * 60_000;

/**
 * Enriched touchpoint data with checklist scoring
 */
export interface EnrichedTouchpoint extends ScheduledProtocolTouchpoint {
  touchpointDetails?: Partial<ProtocolTouchpoint> & {
    title?: string | null;
  };
  checklist?: {
    id: string;
    overallScore: number | null;
    outcome: string | null;
    severity: string | null;
    summary: string | null;
    completedItems: number;
    totalItems: number;
  };
}

function isScheduledTouchpointEditable(
  scheduledTouchpoint: ScheduledProtocolTouchpoint,
  asOfDate: Date = new Date()
): boolean {
  return (
    scheduledTouchpoint.status === 'pending' &&
    !scheduledTouchpoint.executedAt &&
    scheduledTouchpoint.scheduledAt.getTime() > asOfDate.getTime()
  );
}

function getDisplayTouchpoint(
  scheduledTouchpoint: ScheduledProtocolTouchpoint,
  touchpoint?: Partial<ProtocolTouchpoint> | null
): Partial<ProtocolTouchpoint> & { title?: string | null } {
  const definition = getTouchpointDefinition(scheduledTouchpoint, touchpoint);

  return {
    id:
      definition.templateTouchpointId ||
      touchpoint?.id ||
      scheduledTouchpoint.touchpointId ||
      scheduledTouchpoint.id,
    templateId: touchpoint?.templateId || '',
    title: definition.title,
    dayOffset: definition.dayOffset,
    minuteOffset: definition.minuteOffset,
    timeOfDay: definition.timeOfDay,
    channel: definition.channel,
    purpose: definition.purpose,
    checklistItems: definition.checklistItems,
    messageTemplate: definition.messageTemplate,
    promptOverride: definition.promptOverride,
    callVariant: definition.callVariant ?? null,
    dependsOnTouchpointId: definition.dependsOnNodeId || null,
    runIfOutcomes: definition.whenOutcomes || [],
    layoutX: definition.layout.x,
    layoutY: definition.layout.y,
    sortOrder: touchpoint?.sortOrder ?? 0,
  };
}

export class PatientProtocolRepository {
  // ============================================================================
  // PATIENT PROTOCOLS
  // ============================================================================

  /**
   * Assign a protocol to a patient
   */
  async create(data: NewPatientProtocol): Promise<PatientProtocol> {
    // Every path that puts a new protocol on a patient (assignment, the org
    // default journey, B2C enrollment, the cadence tier change, the dashboard's
    // status auto-assign) ends here: no new protocol while an admin has stopped
    // all outreach for the patient (PatientOutreachStoppedError, 0123).
    await assertPatientOutreachSchedulable(data.patientId);
    logger.info('Assigning protocol to patient', {
      patientId: data.patientId,
      templateId: data.templateId,
    });
    const result = await db.insert(patientProtocols).values(data).returning();
    return result[0];
  }

  /**
   * Find a patient protocol by ID
   */
  async findById(id: string): Promise<PatientProtocol | undefined> {
    const result = await db
      .select()
      .from(patientProtocols)
      .where(eq(patientProtocols.id, id))
      .limit(1);
    return result[0];
  }

  /**
   * Find all protocols for a patient
   */
  async findByPatientId(patientId: string): Promise<PatientProtocol[]> {
    return db
      .select()
      .from(patientProtocols)
      .where(eq(patientProtocols.patientId, patientId))
      .orderBy(desc(patientProtocols.createdAt));
  }

  /**
   * Find active protocols for a patient
   */
  async findActiveByPatientId(patientId: string): Promise<PatientProtocol[]> {
    return db
      .select()
      .from(patientProtocols)
      .where(and(eq(patientProtocols.patientId, patientId), eq(patientProtocols.status, 'active')))
      .orderBy(desc(patientProtocols.startDate));
  }

  /**
   * Get all active protocol template IDs currently assigned to patients
   */
  async findAllActiveTemplateIds(): Promise<string[]> {
    try {
      const result = await db
        .select({
          templateId: patientProtocols.templateId,
        })
        .from(patientProtocols)
        .where(eq(patientProtocols.status, 'active'))
        .groupBy(patientProtocols.templateId);

      return result.map((row) => row.templateId).filter((id) => !!id);
    } catch (error) {
      logger.error('Error fetching active template IDs from DB', error);
      return [];
    }
  }

  /**
   * Find protocol with template details
   */
  async findWithTemplate(id: string): Promise<{
    protocol: PatientProtocol;
    template: ProtocolTemplate;
    patient: Patient;
  } | null> {
    const result = await db
      .select({
        protocol: patientProtocols,
        template: protocolTemplates,
        patient: patients,
      })
      .from(patientProtocols)
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .where(eq(patientProtocols.id, id))
      .limit(1);

    return result[0] || null;
  }

  /**
   * Update a patient protocol
   */
  async update(id: string, data: Partial<NewPatientProtocol>): Promise<PatientProtocol> {
    logger.info('Updating patient protocol', { id });
    const result = await db
      .update(patientProtocols)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(patientProtocols.id, id))
      .returning();
    return result[0];
  }

  /**
   * Complete a protocol
   */
  async markCompleted(id: string): Promise<PatientProtocol> {
    return this.update(id, {
      status: 'completed',
      completedAt: new Date(),
    });
  }

  /**
   * Cancel a protocol and all its pending touchpoints
   */
  async cancel(id: string, reason: string): Promise<PatientProtocol> {
    // Cancel all pending touchpoints for this protocol
    await db
      .update(scheduledProtocolTouchpoints)
      .set({ status: 'cancelled' as any, updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.patientProtocolId, id),
          eq(scheduledProtocolTouchpoints.status, 'pending')
        )
      );

    return this.update(id, {
      status: 'cancelled',
      cancelledAt: new Date(),
      cancellationReason: reason,
    });
  }

  /**
   * Cancel every still-pending touchpoint that was CREATED while a dev
   * simulated clock was active for this patient (tagged `result.simClockCreated`
   * by the schedulers). Called when the clock is reset so a fast-forward test
   * leaves no real calls queued for real dates. Only sim-CREATED rows are
   * tagged — a rescheduled ORIGINAL touchpoint is never tagged, so the real
   * protocol schedule is left intact. A no-op in production (no row is ever
   * tagged there). Returns the number cancelled.
   */
  async cancelSimClockCreatedPending(patientId: string): Promise<number> {
    const cancelled = await db
      .update(scheduledProtocolTouchpoints)
      .set({ status: 'cancelled' as any, updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          sql`${scheduledProtocolTouchpoints.result}->>'simClockCreated' = 'true'`,
          inArray(
            scheduledProtocolTouchpoints.patientProtocolId,
            db
              .select({ id: patientProtocols.id })
              .from(patientProtocols)
              .where(eq(patientProtocols.patientId, patientId))
          )
        )
      )
      .returning({ id: scheduledProtocolTouchpoints.id });
    return cancelled.length;
  }

  /**
   * Pause a protocol
   */
  async pause(id: string): Promise<PatientProtocol> {
    return this.update(id, { status: 'paused' });
  }

  /**
   * Resume a paused protocol
   */
  async resume(id: string): Promise<PatientProtocol> {
    // A resumed protocol fires again, so not while outreach is stopped (0123).
    const protocol = await this.findById(id);
    if (protocol) await assertPatientOutreachSchedulable(protocol.patientId);
    return this.update(id, { status: 'active' });
  }

  // ============================================================================
  // ADMIN BULK CONTROLS (pause / resume / cancel every protocol at once)
  // ============================================================================
  //
  // These back the Admin → "Protocol controls" kill switch. They operate on
  // `patient_protocols.status` only — the every-minute safety net
  // (findDueTouchpoints) and executeProtocolSequence both refuse non-active
  // protocols, so flipping status is what actually stops calls and texts.
  // Every method takes an optional org filter (patients.organizationId) because
  // admins are platform-level; undefined = every organization.

  /** Optional org / explicit-id restriction shared by the bulk methods. */
  private bulkOrgCondition(filter?: BulkProtocolFilter): SQL | undefined {
    const conditions: SQL[] = [];
    if (filter?.organizationId) {
      conditions.push(
        inArray(
          patientProtocols.patientId,
          db
            .select({ id: patients.id })
            .from(patients)
            .where(eq(patients.organizationId, filter.organizationId))
        )
      );
    }
    if (filter?.protocolIds) {
      // Selective stop: an explicit empty list must match nothing, never everything.
      conditions.push(
        filter.protocolIds.length > 0 ? inArray(patientProtocols.id, filter.protocolIds) : sql`false`
      );
    }
    if (conditions.length === 0) return undefined;
    return and(...conditions);
  }

  /**
   * Rows for the admin "Protocol controls" list: every active/paused protocol
   * (optionally one org) with the patient, template, how many touchpoints are
   * still queued and what fires next. One query — correlated subqueries for the
   * touchpoint columns — so it stays cheap at pilot scale (hundreds of rows).
   */
  async listForBulkControls(filter?: BulkProtocolFilter): Promise<BulkControlProtocolRow[]> {
    const pendingSql = sql<number>`(
      select count(*)::int from ${scheduledProtocolTouchpoints} t
      where t.patient_protocol_id = ${patientProtocols.id}
        and t.status = 'pending' and t.is_blocked = false and t.executed_at is null
    )`;
    const nextAtSql = sql<Date | null>`(
      select min(t.scheduled_at) from ${scheduledProtocolTouchpoints} t
      where t.patient_protocol_id = ${patientProtocols.id}
        and t.status = 'pending' and t.is_blocked = false and t.executed_at is null
    )`;
    const nextChannelSql = sql<string | null>`(
      select coalesce(pt.channel::text, t.definition_snapshot->>'channel')
      from ${scheduledProtocolTouchpoints} t
      left join ${protocolTouchpoints} pt on pt.id = t.touchpoint_id
      where t.patient_protocol_id = ${patientProtocols.id}
        and t.status = 'pending' and t.is_blocked = false and t.executed_at is null
      order by t.scheduled_at asc limit 1
    )`;
    const rows = await db
      .select({
        protocolId: patientProtocols.id,
        status: patientProtocols.status,
        startDate: patientProtocols.startDate,
        patientId: patients.id,
        firstName: patients.firstName,
        lastName: patients.lastName,
        phone: patients.phone,
        organizationId: patients.organizationId,
        templateName: protocolTemplates.name,
        pendingTouchpoints: pendingSql,
        nextTouchpointAt: nextAtSql,
        nextTouchpointChannel: nextChannelSql,
      })
      .from(patientProtocols)
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .where(and(inArray(patientProtocols.status, ['active', 'paused']), this.bulkOrgCondition(filter)))
      .orderBy(patients.lastName, patients.firstName, patientProtocols.createdAt);
    return rows.map((r) => ({
      ...r,
      status: r.status as 'active' | 'paused',
      pendingTouchpoints: Number(r.pendingTouchpoints) || 0,
      nextTouchpointAt: r.nextTouchpointAt ? new Date(r.nextTouchpointAt as unknown as string) : null,
      nextTouchpointChannel: r.nextTouchpointChannel ?? null,
    }));
  }

  /**
   * Counts the admin console shows before a bulk action: how many protocols
   * are active / paused and how many unblocked touchpoints are still queued on
   * active protocols (i.e. calls/texts that WILL fire unless paused).
   */
  async getBulkControlSummary(filter?: BulkProtocolFilter): Promise<BulkProtocolSummary> {
    const orgCondition = this.bulkOrgCondition(filter);

    const [statusRows, pendingRows] = await Promise.all([
      db
        .select({ status: patientProtocols.status, count: sql<number>`count(*)::int` })
        .from(patientProtocols)
        .where(
          and(inArray(patientProtocols.status, ['active', 'paused']), orgCondition)
        )
        .groupBy(patientProtocols.status),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(scheduledProtocolTouchpoints)
        .innerJoin(
          patientProtocols,
          eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
        )
        .where(
          and(
            eq(patientProtocols.status, 'active'),
            eq(scheduledProtocolTouchpoints.status, 'pending'),
            eq(scheduledProtocolTouchpoints.isBlocked, false),
            isNull(scheduledProtocolTouchpoints.executedAt),
            orgCondition
          )
        ),
    ]);

    const byStatus = new Map(statusRows.map((r) => [r.status, Number(r.count) || 0]));
    return {
      active: byStatus.get('active') ?? 0,
      paused: byStatus.get('paused') ?? 0,
      pendingTouchpoints: Number(pendingRows[0]?.count) || 0,
    };
  }

  /**
   * How many of the given protocol ids are currently 'paused' (within the org
   * filter). Used to tell the admin how many a bulk resume would restore.
   */
  async countPausedAmong(ids: string[], filter?: BulkProtocolFilter): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(patientProtocols)
      .where(
        and(
          inArray(patientProtocols.id, ids),
          eq(patientProtocols.status, 'paused'),
          this.bulkOrgCondition(filter)
        )
      );
    return Number(rows[0]?.count) || 0;
  }

  /**
   * Pause every ACTIVE protocol (optionally within one org). Returns the ids
   * that transitioned so the caller can record which ones a bulk resume may
   * later restore (protocols a clinician paused individually are untouched
   * because they are already 'paused').
   */
  async pauseAllActive(filter?: BulkProtocolFilter): Promise<{ ids: string[] }> {
    const rows = await db
      .update(patientProtocols)
      .set({ status: 'paused', updatedAt: new Date() })
      .where(and(eq(patientProtocols.status, 'active'), this.bulkOrgCondition(filter)))
      .returning({ id: patientProtocols.id });
    logger.info('Bulk-paused active protocols', {
      count: rows.length,
      organizationId: filter?.organizationId ?? null,
    });
    return { ids: rows.map((r) => r.id) };
  }

  /**
   * Resume PAUSED protocols (optionally within one org). When `onlyIds` is
   * given, only those ids are resumed — the admin route passes the ids recorded
   * by the last bulk pause so individually-paused protocols stay paused.
   */
  async resumeAllPaused(
    filter?: BulkProtocolFilter & { onlyIds?: string[] }
  ): Promise<{ ids: string[] }> {
    if (filter?.onlyIds && filter.onlyIds.length === 0) return { ids: [] };
    const rows = await db
      .update(patientProtocols)
      .set({ status: 'active', updatedAt: new Date() })
      .where(
        and(
          eq(patientProtocols.status, 'paused'),
          filter?.onlyIds ? inArray(patientProtocols.id, filter.onlyIds) : undefined,
          this.bulkOrgCondition(filter)
        )
      )
      .returning({ id: patientProtocols.id });
    logger.info('Bulk-resumed paused protocols', {
      count: rows.length,
      organizationId: filter?.organizationId ?? null,
      restrictedToIds: Boolean(filter?.onlyIds),
    });
    return { ids: rows.map((r) => r.id) };
  }

  /**
   * Cancel every ACTIVE and PAUSED protocol (optionally within one org):
   * pending touchpoints → 'cancelled', protocol → 'cancelled' with the reason,
   * and — mirroring the single-protocol cancel route — patients left with no
   * active/paused protocol get their triage status reset to null. Runs in one
   * transaction so a crash can never leave live touchpoints under a cancelled
   * protocol. Irreversible.
   */
  async cancelAll(
    reason: string,
    filter?: BulkProtocolFilter
  ): Promise<{ ids: string[]; touchpointsCancelled: number; patientsReset: number }> {
    const orgCondition = this.bulkOrgCondition(filter);
    return db.transaction(async (tx) => {
      const targets = await tx
        .select({ id: patientProtocols.id, patientId: patientProtocols.patientId })
        .from(patientProtocols)
        .where(and(inArray(patientProtocols.status, ['active', 'paused']), orgCondition));
      if (targets.length === 0) {
        return { ids: [], touchpointsCancelled: 0, patientsReset: 0 };
      }
      const ids = targets.map((t) => t.id);
      const patientIds = [...new Set(targets.map((t) => t.patientId))];

      const cancelledTouchpoints = await tx
        .update(scheduledProtocolTouchpoints)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            inArray(scheduledProtocolTouchpoints.patientProtocolId, ids),
            eq(scheduledProtocolTouchpoints.status, 'pending')
          )
        )
        .returning({ id: scheduledProtocolTouchpoints.id });

      const now = new Date();
      await tx
        .update(patientProtocols)
        .set({
          status: 'cancelled',
          cancelledAt: now,
          cancellationReason: reason,
          updatedAt: now,
        })
        .where(inArray(patientProtocols.id, ids));

      // Same side effect as PATCH /api/protocols/:id/cancel: a patient with no
      // remaining active/paused protocol drops their triage status.
      const resetPatients = await tx
        .update(patients)
        .set({ status: null })
        .where(
          and(
            inArray(patients.id, patientIds),
            sql`not exists (
              select 1 from ${patientProtocols}
              where ${patientProtocols.patientId} = ${patients.id}
                and ${patientProtocols.status} in ('active', 'paused')
            )`
          )
        )
        .returning({ id: patients.id });

      logger.warn('Bulk-cancelled protocols', {
        count: ids.length,
        touchpointsCancelled: cancelledTouchpoints.length,
        patientsReset: resetPatients.length,
        organizationId: filter?.organizationId ?? null,
        reason,
      });
      return {
        ids,
        touchpointsCancelled: cancelledTouchpoints.length,
        patientsReset: resetPatients.length,
      };
    });
  }

  // ============================================================================
  // SCHEDULED TOUCHPOINTS
  // ============================================================================

  /**
   * Create scheduled touchpoints for a protocol
   */
  async createScheduledTouchpoint(
    data: NewScheduledProtocolTouchpoint
  ): Promise<ScheduledProtocolTouchpoint> {
    const result = await db.insert(scheduledProtocolTouchpoints).values(withTelephonyOffSkip(data)).returning();
    return result[0];
  }

  /**
   * Create multiple scheduled touchpoints
   */
  async createScheduledTouchpoints(
    touchpoints: NewScheduledProtocolTouchpoint[]
  ): Promise<ScheduledProtocolTouchpoint[]> {
    if (touchpoints.length === 0) return [];
    const result = await db
      .insert(scheduledProtocolTouchpoints)
      .values(touchpoints.map((row) => withTelephonyOffSkip(row)))
      .returning();
    return result;
  }

  /**
   * Find scheduled touchpoints for a patient protocol
   */
  async findScheduledTouchpoints(
    patientProtocolId: string
  ): Promise<ScheduledProtocolTouchpoint[]> {
    return db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId))
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);
  }

  /**
   * Counts for the deploy-readiness check (no rows, no patient data): pending
   * touchpoints that will come due between the overdue floor and now + window,
   * the earliest of them, and touchpoints dispatched in the last ten minutes
   * that still await their outcome (a call that is ringing or in progress).
   * Same eligibility rules as findDueTouchpoints.
   */
  async countTouchpointsDueSoon(
    now: Date,
    windowMs: number
  ): Promise<{ dueSoon: number; nextDueAt: Date | null; inFlight: number }> {
    const [due] = await db
      .select({
        total: sql<number>`count(*)::int`,
        nextDueAt: sql<Date | string | null>`min(${scheduledProtocolTouchpoints.scheduledAt})`,
      })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
      .where(
        and(
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          eq(scheduledProtocolTouchpoints.isBlocked, false),
          isNull(scheduledProtocolTouchpoints.executedAt),
          eq(patientProtocols.status, 'active'),
          gte(scheduledProtocolTouchpoints.scheduledAt, new Date(now.getTime() - MAX_OVERDUE_MS)),
          lte(scheduledProtocolTouchpoints.scheduledAt, new Date(now.getTime() + windowMs))
        )
      );
    const [flying] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(scheduledProtocolTouchpoints)
      .where(
        and(
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          gte(scheduledProtocolTouchpoints.executedAt, new Date(now.getTime() - 10 * 60_000))
        )
      );
    const next = due?.nextDueAt ? new Date(due.nextDueAt) : null;
    return {
      dueSoon: Number(due?.total ?? 0),
      nextDueAt: next && !Number.isNaN(next.getTime()) ? next : null,
      inFlight: Number(flying?.total ?? 0),
    };
  }

  /**
   * Find due touchpoints (scheduled for today or earlier, still pending)
   */
  async findDueTouchpoints(asOfDate: Date = new Date()): Promise<
    Array<{
      scheduledTouchpoint: ScheduledProtocolTouchpoint;
      touchpoint: ProtocolTouchpoint | null;
      patientProtocol: PatientProtocol;
      patient: Patient;
    }>
  > {
    // Find all pending scheduled touchpoints where scheduledAt <= asOfDate
    // and the parent protocol is active
    const results = await db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
        patientProtocol: patientProtocols,
        patient: patients,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .where(
        and(
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          eq(scheduledProtocolTouchpoints.isBlocked, false),
          lte(scheduledProtocolTouchpoints.scheduledAt, asOfDate),
          // Skip stale/missed schedules: only fire touchpoints that came due
          // within the recent window (prevents catch-up calls on restart).
          gte(scheduledProtocolTouchpoints.scheduledAt, new Date(asOfDate.getTime() - MAX_OVERDUE_MS)),
          eq(patientProtocols.status, 'active'),
          // Exclude touchpoints already dispatched (a call is in flight, awaiting
          // the Twilio outcome webhook) so the safety net never re-dials them.
          isNull(scheduledProtocolTouchpoints.executedAt)
        )
      )
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);

    return results;
  }

  /**
   * Dev time-travel only: every pending, unblocked, not-yet-dispatched touchpoint
   * for ONE patient whose active protocol is due at `asOf`. Unlike
   * findDueTouchpoints there is NO recent-overdue floor — the dev harness
   * deliberately jumps the clock forward, so a touchpoint scheduled days ahead of
   * real "now" must still fire once the simulated clock reaches it. Never used by
   * the production sweep; only the dev-guarded patient tick calls this.
   */
  async findDuePendingForPatient(
    patientId: string,
    asOf: Date
  ): Promise<
    Array<{
      scheduledTouchpoint: ScheduledProtocolTouchpoint;
      touchpoint: ProtocolTouchpoint | null;
      patientProtocol: PatientProtocol;
      patient: Patient;
    }>
  > {
    return db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
        patientProtocol: patientProtocols,
        patient: patients,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          eq(scheduledProtocolTouchpoints.isBlocked, false),
          lte(scheduledProtocolTouchpoints.scheduledAt, asOf),
          eq(patientProtocols.status, 'active'),
          isNull(scheduledProtocolTouchpoints.executedAt)
        )
      )
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);
  }

  /**
   * Dev time-travel only: the patient's next pending touchpoint at or after
   * `asOf` (any active protocol), so the UI can offer "jump to next scheduled
   * call". Returns undefined when nothing is queued ahead.
   *
   * `includeHeldFor` (Nov 10, 2026): also counts a call held with that reason
   * (the in-ED call waiting for the RA's Start). Without it a new ED patient had
   * nothing to jump to (that call is held and every later call waits on it), so
   * the simulated clock never moved.
   */
  async findNextPendingTouchpointForPatient(
    patientId: string,
    asOf: Date,
    options: { includeHeldFor?: string } = {}
  ): Promise<ScheduledProtocolTouchpoint | undefined> {
    const notBlocked = options.includeHeldFor
      ? or(
          eq(scheduledProtocolTouchpoints.isBlocked, false),
          eq(scheduledProtocolTouchpoints.blockedReason, options.includeHeldFor)
        )
      : eq(scheduledProtocolTouchpoints.isBlocked, false);
    const [row] = await db
      .select({ scheduledTouchpoint: scheduledProtocolTouchpoints })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          notBlocked,
          eq(patientProtocols.status, 'active'),
          isNull(scheduledProtocolTouchpoints.executedAt),
          gte(scheduledProtocolTouchpoints.scheduledAt, asOf)
        )
      )
      .orderBy(scheduledProtocolTouchpoints.scheduledAt)
      .limit(1);
    return row?.scheduledTouchpoint;
  }

  /**
   * Find a single scheduled touchpoint with all related details
   * Used for manual touchpoint execution
   */
  async findScheduledTouchpointWithDetails(scheduledTouchpointId: string): Promise<{
    scheduledTouchpoint: ScheduledProtocolTouchpoint;
    touchpoint: ProtocolTouchpoint | null;
    patientProtocol: PatientProtocol;
    patient: Patient;
  } | null> {
    const results = await db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
        patientProtocol: patientProtocols,
        patient: patients,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .limit(1);

    return results[0] || null;
  }

  /**
   * Reschedule a touchpoint to a new date/time
   */
  async rescheduleTouchpoint(
    id: string,
    newScheduledAt: Date
  ): Promise<ScheduledProtocolTouchpoint> {
    logger.info('Rescheduling touchpoint', { id, newScheduledAt });
    const result = await db
      .update(scheduledProtocolTouchpoints)
      .set({
        scheduledAt: newScheduledAt,
        updatedAt: new Date(),
      })
      .where(eq(scheduledProtocolTouchpoints.id, id))
      .returning();
    return result[0];
  }

  /** Reschedule only while the touchpoint is still pending (CAS). */
  /**
   * ED pilot program (6.6.1): this patient's touchpoints executed since `since`
   * (any protocol), with their definition snapshots, newest first. Used to let a
   * reply to a recent safety text take the normal path after hours. Ids and
   * snapshots only.
   */
  async findTouchpointsExecutedSinceForPatient(
    patientId: string,
    since: Date
  ): Promise<Array<{ id: string; executedAt: Date | null; definitionSnapshot: unknown; touchpointId: string | null }>> {
    return db
      .select({
        id: scheduledProtocolTouchpoints.id,
        executedAt: scheduledProtocolTouchpoints.executedAt,
        definitionSnapshot: scheduledProtocolTouchpoints.definitionSnapshot,
        touchpointId: scheduledProtocolTouchpoints.touchpointId,
      })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
      .where(and(eq(patientProtocols.patientId, patientId), gte(scheduledProtocolTouchpoints.executedAt, since)))
      .orderBy(desc(scheduledProtocolTouchpoints.executedAt))
      .limit(20);
  }

  /**
   * ED pilot program (6.6.2): this patient's touchpoints scheduled since `since`
   * (any status, any protocol), with their snapshots. Used to send at most one
   * post-emergency check text per episode of care. Ids and snapshots only.
   */
  async findTouchpointsScheduledSinceForPatient(
    patientId: string,
    since: Date
  ): Promise<Array<{ id: string; status: string; scheduledAt: Date; definitionSnapshot: unknown }>> {
    return db
      .select({
        id: scheduledProtocolTouchpoints.id,
        status: scheduledProtocolTouchpoints.status,
        scheduledAt: scheduledProtocolTouchpoints.scheduledAt,
        definitionSnapshot: scheduledProtocolTouchpoints.definitionSnapshot,
      })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
      .where(and(eq(patientProtocols.patientId, patientId), gte(scheduledProtocolTouchpoints.scheduledAt, since)))
      .orderBy(desc(scheduledProtocolTouchpoints.scheduledAt))
      .limit(50);
  }

  /**
   * ED pilot program (F17): stamp `missedCallSmsSentAt` on a call touchpoint's
   * snapshot after the ED missed-call text, so the retry ladder's own
   * missed-call text (call-retry.ts) is not sent a second time and a retry
   * (which clones the snapshot) never texts again.
   */
  async markMissedCallSmsSent(scheduledTouchpointId: string, at: Date): Promise<void> {
    const [row] = await db
      .select({ definitionSnapshot: scheduledProtocolTouchpoints.definitionSnapshot })
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .limit(1);
    if (!row) return;
    const snapshot = (row.definitionSnapshot ?? {}) as Record<string, unknown>;
    await db
      .update(scheduledProtocolTouchpoints)
      .set({ definitionSnapshot: { ...snapshot, missedCallSmsSentAt: at.toISOString() } as never })
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId));
  }

  async rescheduleTouchpointIfPending(
    touchpointId: string,
    newScheduledAt: Date
  ): Promise<ScheduledProtocolTouchpoint | null> {
    const result = await db
      .update(scheduledProtocolTouchpoints)
      .set({ scheduledAt: newScheduledAt, updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.id, touchpointId),
          eq(scheduledProtocolTouchpoints.status, 'pending')
        )
      )
      .returning();
    return result[0] ?? null;
  }

  /** Cancel only while the touchpoint is still pending (CAS). */
  async cancelTouchpointIfPending(
    touchpointId: string
  ): Promise<ScheduledProtocolTouchpoint | null> {
    const result = await db
      .update(scheduledProtocolTouchpoints)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.id, touchpointId),
          eq(scheduledProtocolTouchpoints.status, 'pending')
        )
      )
      .returning();
    return result[0] ?? null;
  }

  /**
   * Find the next pending voice call touchpoint for a patient (earliest scheduled).
   */
  async findNextPendingCallTouchpointForPatient(
    patientId: string,
    opts: { excludeDispatched?: boolean } = {}
  ): Promise<{
    scheduledTouchpoint: ScheduledProtocolTouchpoint;
    touchpoint: ProtocolTouchpoint | null;
    patientProtocol: PatientProtocol;
  } | null> {
    // A call already dispatched (executedAt set) but still 'pending' is the
    // call in progress right now. `excludeDispatched` skips it so callers on a
    // live call — announcing/rescheduling the NEXT call — look past the one they
    // are on. Default keeps the original behavior for every existing caller.
    const rows = await db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
        patientProtocol: patientProtocols,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          eq(patientProtocols.status, 'active'),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          ...(opts.excludeDispatched
            ? [isNull(scheduledProtocolTouchpoints.executedAt)]
            : [])
        )
      )
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);

    for (const row of rows) {
      const definition = getTouchpointDefinition(row.scheduledTouchpoint, row.touchpoint || undefined);
      if (definition.channel === 'call') {
        return row;
      }
    }

    return null;
  }

  async mergeTouchpointResult(
    id: string,
    partialResult: Record<string, unknown>
  ): Promise<ScheduledProtocolTouchpoint> {
    const existing = await db
      .select({ result: scheduledProtocolTouchpoints.result })
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, id))
      .limit(1);

    const currentResult =
      existing[0]?.result &&
      typeof existing[0].result === 'object' &&
      !Array.isArray(existing[0].result)
        ? (existing[0].result as Record<string, unknown>)
        : {};

    const [updated] = await db
      .update(scheduledProtocolTouchpoints)
      .set({
        result: {
          ...currentResult,
          ...partialResult,
        },
        updatedAt: new Date(),
      })
      .where(eq(scheduledProtocolTouchpoints.id, id))
      .returning();

    return updated;
  }

  /**
   * Mark a scheduled touchpoint as executed
   */
  async markTouchpointExecuted(
    id: string,
    result?: Record<string, unknown>
  ): Promise<ScheduledProtocolTouchpoint> {
    logger.info('Marking touchpoint executed', { id });
    const updateResult = await db
      .update(scheduledProtocolTouchpoints)
      .set({
        status: 'completed',
        executedAt: new Date(),
        result: result || null,
        updatedAt: new Date(),
      })
      .where(eq(scheduledProtocolTouchpoints.id, id))
      .returning();
    return updateResult[0];
  }

  /**
   * Claim a pending, unsent touchpoint before sending it (Nov 4, 2026). Two
   * passes can run at once (the immediate pass after enrollment and the
   * every-minute scheduler, or the cron and the in-process interval); both used
   * to see the same text as ready and both sent it. Stamping executedAt only
   * where it is still empty lets exactly one of them win. Returns false when
   * another pass already has it.
   */
  async claimTouchpointForSend(id: string): Promise<boolean> {
    const rows = await db
      .update(scheduledProtocolTouchpoints)
      .set({ executedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.id, id),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          isNull(scheduledProtocolTouchpoints.executedAt)
        )
      )
      .returning({ id: scheduledProtocolTouchpoints.id });
    return rows.length > 0;
  }

  /** Undo a claim when nothing was sent and the touchpoint is still pending, so the next pass retries it. */
  async releaseTouchpointClaim(id: string): Promise<void> {
    await db
      .update(scheduledProtocolTouchpoints)
      .set({ executedAt: null, updatedAt: new Date() })
      .where(and(eq(scheduledProtocolTouchpoints.id, id), eq(scheduledProtocolTouchpoints.status, 'pending')));
  }

  /**
   * True when this patient already has a completed at-home ED call (Nov 4, 2026):
   * a completed call touchpoint that is not the in-ED session or the in-ED intro.
   * Read from the schedule, not the clock, so simulated time works too.
   */
  async hasCompletedAtHomeEdCall(patientId: string): Promise<boolean> {
    const rows = await db
      .select({ id: scheduledProtocolTouchpoints.id })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          eq(scheduledProtocolTouchpoints.status, 'completed'),
          sql`${scheduledProtocolTouchpoints.definitionSnapshot}->>'channel' = 'call'`,
          sql`coalesce(${scheduledProtocolTouchpoints.definitionSnapshot}->>'purpose', '') not in ('ed_teachback_session', 'ed_intro_session')`
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Hold a pending call until the RA starts it (Nov 6, 2026: the in-ED
   * teach-back). Blocked rows are never picked by the scheduler; the reason
   * tells the start route and the profile it is waiting for the RA.
   */
  async holdTouchpointForRaStart(id: string, reason: string): Promise<boolean> {
    const rows = await db
      .update(scheduledProtocolTouchpoints)
      .set({ isBlocked: true, blockedReason: reason, updatedAt: new Date() })
      .where(and(eq(scheduledProtocolTouchpoints.id, id), eq(scheduledProtocolTouchpoints.status, 'pending')))
      .returning({ id: scheduledProtocolTouchpoints.id });
    return rows.length > 0;
  }

  /**
   * Dev time-travel only (Nov 6, 2026): release every RA-start hold on this
   * patient's active protocols that is due by `asOf`, so the simulated-time bar
   * can run the in-ED call like any other. Returns the released row ids.
   */
  async releaseRaStartHoldsForPatient(patientId: string, asOf: Date, reason: string): Promise<string[]> {
    const rows = await db
      .update(scheduledProtocolTouchpoints)
      .set({ isBlocked: false, blockedReason: null, updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.blockedReason, reason),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          lte(scheduledProtocolTouchpoints.scheduledAt, asOf),
          inArray(
            scheduledProtocolTouchpoints.patientProtocolId,
            db
              .select({ id: patientProtocols.id })
              .from(patientProtocols)
              .where(and(eq(patientProtocols.patientId, patientId), eq(patientProtocols.status, 'active')))
          )
        )
      )
      .returning({ id: scheduledProtocolTouchpoints.id });
    return rows.map((row) => row.id);
  }

  /** Release an RA-start hold (only that hold; a dependency block is left alone). */
  async releaseRaStartHold(id: string, reason: string): Promise<boolean> {
    const rows = await db
      .update(scheduledProtocolTouchpoints)
      .set({ isBlocked: false, blockedReason: null, updatedAt: new Date() })
      .where(and(eq(scheduledProtocolTouchpoints.id, id), eq(scheduledProtocolTouchpoints.blockedReason, reason)))
      .returning({ id: scheduledProtocolTouchpoints.id });
    return rows.length > 0;
  }

  /**
   * Where the patient's most recent completed ED call happened (Nov 4, 2026):
   * 'in_ed' for the in-ED session or intro, 'at_home' for any other call, null
   * when no call is completed. Read from the schedule, so simulated time works.
   */
  async lastCompletedEdCallSetting(patientId: string): Promise<'in_ed' | 'at_home' | null> {
    const [row] = await db
      .select({ purpose: sql<string | null>`${scheduledProtocolTouchpoints.definitionSnapshot}->>'purpose'` })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          eq(scheduledProtocolTouchpoints.status, 'completed'),
          sql`${scheduledProtocolTouchpoints.definitionSnapshot}->>'channel' = 'call'`
        )
      )
      .orderBy(
        sql`${scheduledProtocolTouchpoints.executedAt} desc nulls last`,
        sql`${scheduledProtocolTouchpoints.updatedAt} desc`
      )
      .limit(1);
    if (!row) return null;
    return row.purpose === 'ed_teachback_session' || row.purpose === 'ed_intro_session' ? 'in_ed' : 'at_home';
  }

  /**
   * Mark a call touchpoint as dispatched (call placed, awaiting the Twilio
   * outcome webhook). Sets executedAt but LEAVES status 'pending' so the webhook
   * can still record the final outcome — while the executedAt stamp keeps the
   * safety-net cron from re-dialing the same call every minute.
   */
  async markTouchpointDispatched(id: string): Promise<void> {
    await db
      .update(scheduledProtocolTouchpoints)
      .set({ executedAt: new Date(), updatedAt: new Date() })
      .where(eq(scheduledProtocolTouchpoints.id, id));
  }

  /**
   * Re-tag a pending touchpoint with a call variant (doc 11 PR-4): merges the
   * variant into the definition snapshot and appends extra guidance to the
   * prompt override. Returns null if the touchpoint is missing or no longer
   * pending (it may have executed between lookup and re-tag).
   */
  async setTouchpointCallVariant(
    scheduledTouchpointId: string,
    callVariant: string,
    guidanceAppend?: string
  ): Promise<ScheduledProtocolTouchpoint | null> {
    const rows = await db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .limit(1);
    const existing = rows[0];
    if (!existing || existing.status !== 'pending' || existing.executedAt) return null;

    const snapshot = (existing.definitionSnapshot as Record<string, unknown> | null) ?? {};
    const previousOverride =
      typeof snapshot.promptOverride === 'string' ? snapshot.promptOverride : '';
    const nextSnapshot = {
      ...snapshot,
      callVariant,
      promptOverride:
        [previousOverride, guidanceAppend].filter(Boolean).join('\n\n') || null,
    };

    const [updated] = await db
      .update(scheduledProtocolTouchpoints)
      .set({ definitionSnapshot: nextSnapshot, updatedAt: new Date() })
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .returning();
    logger.info('Re-tagged touchpoint call variant', { scheduledTouchpointId, callVariant });
    return updated ?? null;
  }

  /**
   * Skip a scheduled touchpoint
   */
  async skipTouchpoint(id: string, reason?: string): Promise<ScheduledProtocolTouchpoint> {
    logger.info('Skipping touchpoint', { id, reason });
    const result = await db
      .update(scheduledProtocolTouchpoints)
      .set({
        status: 'skipped',
        result: reason ? { skipReason: reason } : null,
        updatedAt: new Date(),
      })
      .where(eq(scheduledProtocolTouchpoints.id, id))
      .returning();
    return result[0];
  }

  // ============================================================================
  // PROTOCOL SCHEDULING
  // ============================================================================

  /**
   * Schedule all touchpoints for a newly assigned protocol
   * Calculates scheduled dates based on start date + day offsets
   */
  async scheduleProtocolTouchpoints(
    patientProtocolId: string,
    startDate: Date,
    touchpoints: ProtocolTouchpoint[]
  ): Promise<ScheduledProtocolTouchpoint[]> {
    const graph = buildTemplateGraphDocument(
      {
        id: '',
        templateFamilyId: null,
        version: 1,
        accessScope: 'private',
        name: '',
        description: null,
        type: 'custom',
        presetKey: null,
        defaultLanguage: 'en',
        caregiverMode: null,
        isActive: true,
        canvasState: {},
        escalationRules: {},
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as ProtocolTemplate,
      touchpoints
    );

    const hasExplicitEdges = touchpoints.some((touchpoint) => !!touchpoint.dependsOnTouchpointId);

    return this.scheduleGraphDocument(
      patientProtocolId,
      startDate,
      hasExplicitEdges ? graph : this.addSequentialFallbackEdges(graph),
      {
        id: '',
        templateFamilyId: null,
        version: 1,
        accessScope: 'private',
        name: '',
        description: null,
        type: 'custom',
        presetKey: null,
        defaultLanguage: 'en',
        caregiverMode: null,
        isActive: true,
        canvasState: {},
        escalationRules: {},
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as ProtocolTemplate,
      touchpoints
    );
  }

  /**
   * Schedule touchpoints from a versioned template graph
   */
  async scheduleTemplateTouchpoints(
    patientProtocolId: string,
    startDate: Date,
    template: ProtocolTemplate,
    touchpoints: ProtocolTouchpoint[]
  ): Promise<ScheduledProtocolTouchpoint[]> {
    const graph = buildTemplateGraphDocument(template, touchpoints);
    const hasExplicitEdges = Boolean(
      (template.canvasState as { hasExplicitEdges?: boolean } | null)?.hasExplicitEdges
    );

    return this.scheduleGraphDocument(
      patientProtocolId,
      startDate,
      hasExplicitEdges ? graph : this.addSequentialFallbackEdges(graph),
      template,
      touchpoints
    );
  }

  /**
   * Get protocol completion statistics
   */
  async getProtocolStats(patientProtocolId: string): Promise<{
    total: number;
    completed: number;
    pending: number;
    skipped: number;
    completionRate: number;
  }> {
    const touchpoints = await this.findScheduledTouchpoints(patientProtocolId);

    const total = touchpoints.length;
    const completed = touchpoints.filter((t) => t.status === 'completed').length;
    const pending = touchpoints.filter((t) => t.status === 'pending').length;
    const skipped = touchpoints.filter((t) => t.status === 'skipped').length;
    const completionRate = total > 0 ? (completed / total) * 100 : 0;

    return { total, completed, pending, skipped, completionRate };
  }

  /**
   * Check if a protocol is complete (all touchpoints executed)
   */
  async checkProtocolCompletion(patientProtocolId: string): Promise<boolean> {
    const stats = await this.getProtocolStats(patientProtocolId);
    return stats.pending === 0;
  }

  // ============================================================================
  // TIMELINE WITH SCORES
  // ============================================================================

  /**
   * Find scheduled touchpoints with their checklist scores
   */
  async findScheduledTouchpointsWithScores(
    patientProtocolId: string
  ): Promise<EnrichedTouchpoint[]> {
    // Get scheduled touchpoints with touchpoint details
    const touchpointsResult = await db
      .select({
        scheduled: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .where(eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId))
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);

    // Get checklists for this protocol
    const checklists = await db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.patientProtocolId, patientProtocolId));

    // Map checklists by scheduled touchpoint ID
    const checklistMap = new Map<string, InteractionChecklist>();
    for (const checklist of checklists) {
      if (checklist.scheduledTouchpointId) {
        checklistMap.set(checklist.scheduledTouchpointId, checklist);
      }
    }

    // Enrich touchpoints with checklist data
    return touchpointsResult.map(({ scheduled, touchpoint }) => {
      const checklist = checklistMap.get(scheduled.id);
      const displayTouchpoint = getDisplayTouchpoint(scheduled, touchpoint);

      const enriched: EnrichedTouchpoint = {
        ...scheduled,
        touchpointDetails: displayTouchpoint,
      };

      if (checklist) {
        const expectedItems = (checklist.expectedItems as any[]) || [];
        const completedItems = (checklist.completedItems as any[]) || [];
        const explanation = (checklist.scoreExplanation as any) || {};

        enriched.checklist = {
          id: checklist.id,
          overallScore: checklist.overallScore ? parseFloat(checklist.overallScore) : null,
          outcome: checklist.outcome || null,
          severity: checklist.severity || null,
          summary: explanation.summary || null,
          completedItems: completedItems.length,
          totalItems: expectedItems.length,
        };
      }

      return enriched;
    });
  }

  // ============================================================================
  // TRENDS
  // ============================================================================

  /**
   * Get protocol trends based on recent touchpoints
   */
  async getProtocolTrends(patientProtocolId: string): Promise<{
    adherenceTrend: number[];
    riskTrend: 'improving' | 'stable' | 'declining';
    engagementRate: number;
    recentScores: Array<{ date: Date; score: number; severity: string }>;
  }> {
    // Get recent checklists for this protocol
    const checklists = await db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.patientProtocolId, patientProtocolId))
      .orderBy(desc(interactionChecklists.startedAt))
      .limit(10);

    if (checklists.length === 0) {
      return {
        adherenceTrend: [],
        riskTrend: 'stable',
        engagementRate: 0,
        recentScores: [],
      };
    }

    // Calculate adherence trend (last 7 scores)
    const adherenceTrend = checklists
      .slice(0, 7)
      .map((c) => parseFloat(c.overallScore || '0'))
      .reverse(); // Oldest to newest

    // Calculate risk trend based on severity changes
    const severities = checklists.slice(0, 5).map((c) => c.severity || 'yellow');

    const severityScores: Record<string, number> = { green: 3, yellow: 2, red: 1 };
    const recentSeverityScore =
      severities.slice(0, 2).reduce((sum, s) => sum + (severityScores[s] || 2), 0) /
      Math.min(2, severities.length);
    const olderSeverityScore =
      severities.slice(2).reduce((sum, s) => sum + (severityScores[s] || 2), 0) /
      Math.max(1, severities.slice(2).length);

    let riskTrend: 'improving' | 'stable' | 'declining' = 'stable';
    if (recentSeverityScore > olderSeverityScore + 0.3) {
      riskTrend = 'improving';
    } else if (recentSeverityScore < olderSeverityScore - 0.3) {
      riskTrend = 'declining';
    }

    // Calculate engagement rate (% of touchpoints with non-no_answer outcome)
    const engagedCount = checklists.filter(
      (c) => c.outcome && !['no_answer', 'voicemail'].includes(c.outcome)
    ).length;
    const engagementRate = (engagedCount / checklists.length) * 100;

    // Recent scores for sparkline
    const recentScores = checklists
      .slice(0, 7)
      .map((c) => ({
        date: c.startedAt,
        score: parseFloat(c.overallScore || '0'),
        severity: c.severity || 'yellow',
      }))
      .reverse();

    return {
      adherenceTrend,
      riskTrend,
      engagementRate,
      recentScores,
    };
  }

  /**
   * Get patient-level protocol summary with trends
   */
  async getPatientProtocolSummary(patientId: string): Promise<{
    activeProtocols: number;
    totalTouchpoints: number;
    completedTouchpoints: number;
    averageScore: number;
    riskLevel: InteractionSeverity;
    engagementRate: number;
  }> {
    const protocols = await this.findActiveByPatientId(patientId);

    let totalTouchpoints = 0;
    let completedTouchpoints = 0;
    let totalScore = 0;
    let scoreCount = 0;
    let redCount = 0;
    let yellowCount = 0;
    let greenCount = 0;
    let engagedCount = 0;
    let totalInteractions = 0;

    for (const protocol of protocols) {
      const stats = await this.getProtocolStats(protocol.id);
      totalTouchpoints += stats.total;
      completedTouchpoints += stats.completed;

      // Get checklists for scoring
      const checklists = await db
        .select()
        .from(interactionChecklists)
        .where(eq(interactionChecklists.patientProtocolId, protocol.id));

      for (const checklist of checklists) {
        totalInteractions++;

        if (checklist.overallScore) {
          totalScore += parseFloat(checklist.overallScore);
          scoreCount++;
        }

        if (checklist.severity === 'red') redCount++;
        else if (checklist.severity === 'yellow') yellowCount++;
        else if (checklist.severity === 'green') greenCount++;

        if (checklist.outcome && !['no_answer', 'voicemail'].includes(checklist.outcome)) {
          engagedCount++;
        }
      }
    }

    // Determine overall risk level
    let riskLevel: InteractionSeverity = 'green';
    if (redCount > 0) {
      riskLevel = 'red';
    } else if (yellowCount > greenCount) {
      riskLevel = 'yellow';
    }

    return {
      activeProtocols: protocols.length,
      totalTouchpoints,
      completedTouchpoints,
      averageScore: scoreCount > 0 ? totalScore / scoreCount : 0,
      riskLevel,
      engagementRate: totalInteractions > 0 ? (engagedCount / totalInteractions) * 100 : 0,
    };
  }

  // ============================================================================
  // CTP PROTOCOL: MINUTE OFFSETS & DEPENDENCY SCHEDULING
  // ============================================================================

  /**
   * Schedule all touchpoints for a protocol with minute-level offsets and dependencies
   * This is the enhanced version for CTP protocols that handles:
   * - Minute offsets for precise scheduling
   * - Dependency blocking for conditional touchpoints
   * - SMS gating based on patient consent
   */
  async scheduleProtocolTouchpointsWithDependencies(
    patientProtocolId: string,
    startDate: Date,
    touchpoints: ProtocolTouchpoint[],
    smsAllowed: boolean = false
  ): Promise<ScheduledProtocolTouchpoint[]> {
    const graph = buildTemplateGraphDocument(
      {
        id: '',
        templateFamilyId: null,
        version: 1,
        accessScope: 'private',
        name: '',
        description: null,
        type: 'custom',
        presetKey: null,
        defaultLanguage: 'en',
        caregiverMode: null,
        isActive: true,
        canvasState: { hasExplicitEdges: true },
        escalationRules: {},
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as ProtocolTemplate,
      touchpoints
    );

    const createdTouchpoints = await this.scheduleGraphDocument(
      patientProtocolId,
      startDate,
      graph,
      {
        id: '',
        templateFamilyId: null,
        version: 1,
        accessScope: 'private',
        name: '',
        description: null,
        type: 'custom',
        presetKey: null,
        defaultLanguage: 'en',
        caregiverMode: null,
        isActive: true,
        canvasState: { hasExplicitEdges: true },
        escalationRules: {},
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as ProtocolTemplate,
      touchpoints
    );

    if (smsAllowed) {
      return createdTouchpoints;
    }

    const smsTouchpointIds = createdTouchpoints
      .filter((touchpoint) => getTouchpointDefinition(touchpoint).channel === 'sms')
      .map((touchpoint) => touchpoint.id);

    if (smsTouchpointIds.length === 0) {
      return createdTouchpoints;
    }

    const blockedRows = await Promise.all(
      smsTouchpointIds.map((touchpointId) =>
        db
          .update(scheduledProtocolTouchpoints)
          .set({
            isBlocked: true,
            blockedReason: 'sms_not_allowed',
            updatedAt: new Date(),
          })
          .where(eq(scheduledProtocolTouchpoints.id, touchpointId))
          .returning()
      )
    );

    const blockedById = new Map(
      blockedRows
        .map((row) => row[0])
        .filter(Boolean)
        .map((row) => [row.id, row] as const)
    );

    return createdTouchpoints.map((touchpoint) => blockedById.get(touchpoint.id) || touchpoint);
  }

  private addSequentialFallbackEdges(graph: ProtocolGraphDocument): ProtocolGraphDocument {
    if (graph.edges.length > 0 || graph.nodes.length <= 1) {
      return graph;
    }

    const orderedNodes = [...graph.nodes].sort((left, right) => {
      if (left.dayOffset !== right.dayOffset) return left.dayOffset - right.dayOffset;
      if (left.minuteOffset !== right.minuteOffset) return left.minuteOffset - right.minuteOffset;
      if (left.layout.y !== right.layout.y) return left.layout.y - right.layout.y;
      return left.title.localeCompare(right.title);
    });

    return {
      ...graph,
      edges: orderedNodes.slice(1).map((node, index) => ({
        id: `${orderedNodes[index].id}->${node.id}`,
        sourceNodeId: orderedNodes[index].id,
        targetNodeId: node.id,
        whenOutcomes: null,
      })),
    };
  }

  private async scheduleGraphDocument(
    patientProtocolId: string,
    startDate: Date,
    graph: ProtocolGraphDocument,
    template: ProtocolTemplate,
    templateTouchpoints: ProtocolTouchpoint[] = []
  ): Promise<ScheduledProtocolTouchpoint[]> {
    const normalizedGraph = normalizeGraphDocument(graph);
    validateGraphDocument(normalizedGraph);
    const tcmRules = getTcmProtocolRules(
      (template.escalationRules as EscalationRules | null) || null
    );

    const orderedNodes = [...normalizedGraph.nodes].sort(
      (left, right) =>
        computeNodeSortOrder(normalizedGraph.nodes, left.id) -
        computeNodeSortOrder(normalizedGraph.nodes, right.id)
    );
    const incomingEdgeByTargetId = new Map(
      normalizedGraph.edges.map((edge) => [edge.targetNodeId, edge] as const)
    );
    const templateTouchpointById = new Map(
      templateTouchpoints.map((touchpoint) => [touchpoint.id, touchpoint])
    );
    const scheduledIdByNodeId = new Map<string, string>();

    for (const node of orderedNodes) {
      scheduledIdByNodeId.set(node.id, randomUUID());
    }

    // Doc 11 PR-2 (dark behind FEATURE_PROTOCOL_SCHEDULING_V2): schedule on
    // the patient's local calendar and clamp into the calling window. TCM
    // protocols keep their business-day path unchanged.
    const schedulingTimeZone =
      !tcmRules && isProtocolSchedulingV2Enabled()
        ? await this.resolveSchedulingTimeZone(patientProtocolId)
        : null;

    const scheduledTouchpointsData: NewScheduledProtocolTouchpoint[] = orderedNodes.map((node) => {
      const incomingEdge = incomingEdgeByTargetId.get(node.id);
      const templateTouchpoint = templateTouchpointById.get(node.id);
      const callWindow = schedulingTimeZone
        ? { ...DEFAULT_CALL_WINDOW, timeZone: schedulingTimeZone }
        : undefined;
      const scheduledAt = computeScheduledAtForNode(startDate, node, {
        useBusinessDays: Boolean(tcmRules),
        excludeFederalHolidays: tcmRules?.excludeFederalHolidays,
        respectStartDateClock: !tcmRules,
        timeZone: schedulingTimeZone ?? undefined,
        callWindow,
      });
      // same_day nodes are clamped into the calling window whether or not
      // FEATURE_PROTOCOL_SCHEDULING_V2 supplied a patient time zone (the
      // clamp falls back to DEFAULT_CALL_WINDOW inside
      // computeScheduledAtForNode). Record the deferral against that SAME
      // window, otherwise a same-day call pushed to the next morning with the
      // flag off leaves no trace that the same-day promise was missed.
      const sameDayDeferral =
        node.timeOfDay === 'same_day'
          ? computeSameDayDeferral(
              startDate,
              node.minuteOffset ?? 0,
              callWindow ?? DEFAULT_CALL_WINDOW
            )
          : null;

      return {
        id: scheduledIdByNodeId.get(node.id),
        patientProtocolId,
        touchpointId: templateTouchpoint?.id || null,
        scheduledAt,
        status: 'pending',
        definitionSnapshot: {
          ...buildScheduledTouchpointSnapshot(node, {
            templateTouchpointId: templateTouchpoint?.id || null,
            dependsOnNodeId: incomingEdge?.sourceNodeId || null,
            whenOutcomes: incomingEdge?.whenOutcomes || null,
          }),
          ...(sameDayDeferral
            ? {
                sameDayDeferred: {
                  from: sameDayDeferral.from.toISOString(),
                  to: sameDayDeferral.to.toISOString(),
                  reason: sameDayDeferral.reason,
                },
              }
            : {}),
        },
        attemptNumber: 1,
        isBlocked: Boolean(incomingEdge),
        blockedReason: incomingEdge ? 'waiting_for_dependency' : null,
        dependencyId: incomingEdge
          ? scheduledIdByNodeId.get(incomingEdge.sourceNodeId) || null
          : null,
      };
    });

    // Enrollment-time ceiling: ≤2 unblocked calls per patient-local day.
    // Dependency-gated retries are attempts of the same contact and exempt.
    if (schedulingTimeZone) {
      const capItems = scheduledTouchpointsData.map((row, index) => ({
        row,
        scheduledAt: new Date(row.scheduledAt),
        channel: orderedNodes[index].channel,
        isBlocked: Boolean(row.isBlocked),
      }));
      const { moved } = enforceDailyCallCap(capItems, schedulingTimeZone);
      if (moved > 0) {
        for (const item of capItems) {
          item.row.scheduledAt = item.scheduledAt;
        }
        logger.info('Daily call cap moved touchpoints at enrollment', {
          patientProtocolId,
          moved,
          timeZone: schedulingTimeZone,
        });
      }
    }

    const createdTouchpoints = await this.createScheduledTouchpoints(scheduledTouchpointsData);

    logger.info('Scheduled protocol graph touchpoints', {
      patientProtocolId,
      created: createdTouchpoints.length,
      blocked: createdTouchpoints.filter((touchpoint) => touchpoint.isBlocked).length,
    });

    return createdTouchpoints;
  }

  /**
   * Patient timezone for scheduling: the learned call-rubric timezone when one
   * exists, else the program default (America/New_York). Never throws — a
   * lookup failure falls back to the default so scheduling can't be blocked.
   */
  async resolveSchedulingTimeZone(patientProtocolId: string): Promise<string> {
    try {
      const protocol = await this.findById(patientProtocolId);
      if (!protocol) return DEFAULT_PATIENT_TIMEZONE;
      const rubric = await callRubricRepository.findByPatientId(protocol.patientId);
      return rubric?.timezone || DEFAULT_PATIENT_TIMEZONE;
    } catch (error) {
      logger.warn('Failed to resolve patient scheduling timezone — using default', {
        patientProtocolId,
        error: error instanceof Error ? error.message : String(error),
      });
      return DEFAULT_PATIENT_TIMEZONE;
    }
  }

  /**
   * Count call touchpoints already executed/dispatched for this patient on
   * the given patient-local day (runtime side of the ≤2 calls/day ceiling).
   * executedAt is stamped at dispatch for calls, so in-flight calls count.
   */
  async countPatientCallTouchpointsOnLocalDay(
    patientId: string,
    asOf: Date,
    timeZone: string
  ): Promise<number> {
    const since = new Date(asOf.getTime() - 48 * 60 * 60 * 1000);
    const rows = await db
      .select({ scheduled: scheduledProtocolTouchpoints })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          gte(scheduledProtocolTouchpoints.executedAt, since)
        )
      );

    const dayKey = localDayKey(asOf, timeZone);
    return rows.filter(({ scheduled }) => {
      if (!scheduled.executedAt) return false;
      const snapshot = scheduled.definitionSnapshot as { channel?: string } | null;
      if (snapshot?.channel !== 'call') return false;
      return localDayKey(new Date(scheduled.executedAt), timeZone) === dayKey;
    }).length;
  }

  /**
   * Record the outcome of a touchpoint execution and resolve dependencies
   */
  async recordTouchpointOutcome(
    scheduledTouchpointId: string,
    outcome: string,
    attemptNumber?: number
  ): Promise<{
    updatedTouchpoint: ScheduledProtocolTouchpoint;
    unblockedTouchpoints: ScheduledProtocolTouchpoint[];
    skippedTouchpoints: ScheduledProtocolTouchpoint[];
  }> {
    logger.info('Recording touchpoint outcome', { scheduledTouchpointId, outcome, attemptNumber });

    // Update the touchpoint with outcome
    const [updatedTouchpoint] = await db
      .update(scheduledProtocolTouchpoints)
      .set({
        outcome,
        attemptNumber: attemptNumber || 1,
        status: 'completed',
        executedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .returning();

    const { unblockedTouchpoints, skippedTouchpoints } = await this.resolveDependents(
      scheduledTouchpointId,
      outcome
    );

    return {
      updatedTouchpoint,
      unblockedTouchpoints,
      skippedTouchpoints,
    };
  }

  /**
   * Release the touchpoints that depend on one that just resolved: unblock each
   * ungated dependent, and skip the whole branch of any gated one the outcome
   * does not satisfy. Does NOT touch the resolving touchpoint's own row, so a
   * skipped dependency keeps its 'skipped' status. Shared by
   * recordTouchpointOutcome (a real outcome) and resolveDependentsAfterSkip
   * (the synthetic 'skipped' outcome).
   */
  private async resolveDependents(
    scheduledTouchpointId: string,
    outcome: string
  ): Promise<{
    unblockedTouchpoints: ScheduledProtocolTouchpoint[];
    skippedTouchpoints: ScheduledProtocolTouchpoint[];
  }> {
    const dependentTouchpoints = await db
      .select({
        scheduled: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .where(eq(scheduledProtocolTouchpoints.dependencyId, scheduledTouchpointId));

    const unblockedTouchpoints: ScheduledProtocolTouchpoint[] = [];
    const skippedTouchpoints: ScheduledProtocolTouchpoint[] = [];

    for (const { scheduled, touchpoint } of dependentTouchpoints) {
      const definition = getTouchpointDefinition(scheduled, touchpoint);
      const runIfOutcomes = definition.whenOutcomes || [];

      if (dependentRunsForOutcome(outcome, runIfOutcomes)) {
        // Unblock this touchpoint
        const [unblocked] = await db
          .update(scheduledProtocolTouchpoints)
          .set({
            isBlocked: false,
            blockedReason: null,
            updatedAt: new Date(),
          })
          .where(eq(scheduledProtocolTouchpoints.id, scheduled.id))
          .returning();
        unblockedTouchpoints.push(unblocked);
        logger.info('Unblocked dependent touchpoint', { id: scheduled.id, outcome });
      } else {
        const skippedBranch = await this.skipTouchpointBranch(
          scheduled.id,
          `outcome_${outcome}_not_in_${runIfOutcomes.join(',')}`
        );
        skippedTouchpoints.push(...skippedBranch);
        logger.info('Skipped dependent touchpoint', {
          id: scheduled.id,
          outcome,
          expectedOutcomes: runIfOutcomes,
        });
      }
    }

    return { unblockedTouchpoints, skippedTouchpoints };
  }

  /**
   * A touchpoint was SKIPPED rather than completed — e.g. an ED patient asked
   * for no texts, so the Day 1 SMS never sent. The skip keeps its own 'skipped'
   * status, but its dependents must still be released or the downstream call
   * chain (Day 2, Day 7, …) stays is_blocked forever and never fires. Runs the
   * same dependent resolution as a real outcome, under the synthetic 'skipped'
   * outcome, without altering the skipped row.
   */
  async resolveDependentsAfterSkip(scheduledTouchpointId: string): Promise<{
    unblockedTouchpoints: ScheduledProtocolTouchpoint[];
    skippedTouchpoints: ScheduledProtocolTouchpoint[];
  }> {
    return this.resolveDependents(scheduledTouchpointId, SKIPPED_DEPENDENCY_OUTCOME);
  }

  private async skipTouchpointBranch(
    scheduledTouchpointId: string,
    reason: string
  ): Promise<ScheduledProtocolTouchpoint[]> {
    const [current] = await db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .limit(1);

    if (!current || current.status !== 'pending') {
      return [];
    }

    const [skipped] = await db
      .update(scheduledProtocolTouchpoints)
      .set({
        status: 'skipped',
        blockedReason: reason,
        updatedAt: new Date(),
      })
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .returning();

    const descendants = await db
      .select({ id: scheduledProtocolTouchpoints.id })
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.dependencyId, scheduledTouchpointId));

    const skippedDescendants = await Promise.all(
      descendants.map((descendant) => this.skipTouchpointBranch(descendant.id, reason))
    );

    return [skipped, ...skippedDescendants.flat()].filter(Boolean) as ScheduledProtocolTouchpoint[];
  }

  /**
   * Check if escalation should be triggered based on escalation rules
   */
  async checkEscalation(patientProtocolId: string): Promise<{
    shouldEscalate: boolean;
    action?: {
      action: string;
      reason: string;
      attemptCount: number;
    };
  }> {
    // Get the patient protocol with template
    const protocolData = await this.findWithTemplate(patientProtocolId);
    if (!protocolData) {
      return { shouldEscalate: false };
    }

    const { template } = protocolData;
    const escalationRules = (template.escalationRules as any) || {};

    if (!escalationRules.max_attempts) {
      return { shouldEscalate: false };
    }

    const maxAttempts = escalationRules.max_attempts;
    const attemptWindowDays = escalationRules.attempt_window_days || 7;

    // Count failed attempts within the window
    const windowStart = new Date();
    windowStart.setDate(windowStart.getDate() - attemptWindowDays);

    const touchpoints = await db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(
        and(
          eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId),
          eq(scheduledProtocolTouchpoints.status, 'completed')
        )
      );

    // Filter to call attempts within window with failed outcomes
    const failedOutcomes = ['no_answer', 'busy', 'wrong_number'];
    const failedAttempts = touchpoints.filter((t) => {
      const executedAt = t.executedAt ? new Date(t.executedAt) : null;
      return (
        executedAt && executedAt >= windowStart && t.outcome && failedOutcomes.includes(t.outcome)
      );
    });

    // Check if successful contact was made
    const successOutcomes = ['answered', 'scheduled'];
    const hasSuccess = touchpoints.some((t) => t.outcome && successOutcomes.includes(t.outcome));

    if (hasSuccess) {
      return { shouldEscalate: false };
    }

    if (failedAttempts.length >= maxAttempts) {
      const onExhausted = escalationRules.on_exhausted || {
        action: 'notify_referrer',
        reason: 'unable_to_reach',
      };

      logger.warn('Escalation triggered', {
        patientProtocolId,
        failedAttempts: failedAttempts.length,
        maxAttempts,
      });

      return {
        shouldEscalate: true,
        action: {
          action: onExhausted.action,
          reason: onExhausted.reason,
          attemptCount: failedAttempts.length,
        },
      };
    }

    return { shouldEscalate: false };
  }

  /**
   * Find unblocked, pending touchpoints ready for execution
   */
  async findReadyTouchpoints(
    patientProtocolId: string,
    asOfDate: Date = new Date()
  ): Promise<
    Array<{
      scheduledTouchpoint: ScheduledProtocolTouchpoint;
      touchpoint: ProtocolTouchpoint | null;
    }>
  > {
    return db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .where(
        and(
          eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          eq(scheduledProtocolTouchpoints.isBlocked, false),
          lte(scheduledProtocolTouchpoints.scheduledAt, asOfDate),
          isNull(scheduledProtocolTouchpoints.executedAt)
        )
      )
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);
  }

  /**
   * Find execution-ready touchpoints with patient and protocol context
   */
  async findReadyTouchpointsWithContext(
    patientProtocolId: string,
    asOfDate: Date = new Date()
  ): Promise<
    Array<{
      scheduledTouchpoint: ScheduledProtocolTouchpoint;
      touchpoint: ProtocolTouchpoint | null;
      patientProtocol: PatientProtocol;
      patient: Patient;
    }>
  > {
    return db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
        patientProtocol: patientProtocols,
        patient: patients,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .where(
        and(
          eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          eq(scheduledProtocolTouchpoints.isBlocked, false),
          lte(scheduledProtocolTouchpoints.scheduledAt, asOfDate),
          // Skip stale/missed schedules (overdue beyond the grace window) so a
          // server restart never dials old catch-up touchpoints.
          gte(scheduledProtocolTouchpoints.scheduledAt, new Date(asOfDate.getTime() - MAX_OVERDUE_MS)),
          // Skip touchpoints already dispatched (call in flight) so a pending
          // call awaiting its Twilio webhook is never dialed twice.
          isNull(scheduledProtocolTouchpoints.executedAt)
        )
      )
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);
  }

  /**
   * Update SMS allowed status for a patient protocol
   */
  async updateSmsAllowed(
    patientProtocolId: string,
    smsAllowed: boolean,
    reason?: string
  ): Promise<PatientProtocol> {
    logger.info('Updating SMS allowed status', { patientProtocolId, smsAllowed, reason });

    const [updated] = await db
      .update(patientProtocols)
      .set({
        smsAllowed,
        smsAllowedReason: reason || null,
        updatedAt: new Date(),
      })
      .where(eq(patientProtocols.id, patientProtocolId))
      .returning();

    // If SMS was just enabled, unblock any SMS touchpoints
    if (smsAllowed) {
      await db
        .update(scheduledProtocolTouchpoints)
        .set({
          isBlocked: false,
          blockedReason: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId),
            eq(scheduledProtocolTouchpoints.blockedReason, 'sms_not_allowed')
          )
        );
    }

    return updated;
  }

  // ============================================================================
  // ACTIVE PROTOCOLS MONITOR
  // ============================================================================

  /**
   * Find all active protocols across all patients with enriched details
   * Used for the Active Protocols Monitor page
   */
  /**
   * Merge extra keys into a scheduled touchpoint's definitionSnapshot (e.g.
   * `verificationEscalationId` so a verification callback — and every retry
   * cloned from it by call-retry.ts — can be found again by escalation).
   */
  async tagTouchpointSnapshot(
    scheduledTouchpointId: string,
    extra: Record<string, unknown>
  ): Promise<ScheduledProtocolTouchpoint | undefined> {
    const [existing] = await db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .limit(1);
    if (!existing) return undefined;
    const snapshot = (existing.definitionSnapshot ?? {}) as Record<string, unknown>;
    const [updated] = await db
      .update(scheduledProtocolTouchpoints)
      .set({ definitionSnapshot: { ...snapshot, ...extra }, updatedAt: new Date() })
      .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
      .returning();
    return updated;
  }

  /** Touchpoints whose definitionSnapshot->>key equals value (all statuses), oldest first. */
  async findTouchpointsBySnapshotTag(key: string, value: string): Promise<ScheduledProtocolTouchpoint[]> {
    return db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(sql`${scheduledProtocolTouchpoints.definitionSnapshot} ->> ${key} = ${value}`)
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);
  }

  /**
   * Coverage feed (Laura units / population lens): every ACTIVE enrollment,
   * optionally restricted to patients in the given organizations (undefined =
   * unscoped, [] = none), with that enrollment's touchpoints scheduled in
   * [start, end). Two queries, no per-row fan-out — the metric module counts.
   */
  async findActiveEnrollmentsWithTouchpointsInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<
    Array<{
      patientProtocolId: string;
      patientId: string;
      organizationId: string | null;
      templateName: string;
      startDate: Date;
      touchpoints: Array<
        Pick<
          ScheduledProtocolTouchpoint,
          'id' | 'scheduledAt' | 'executedAt' | 'status' | 'outcome' | 'definitionSnapshot'
        >
      >;
    }>
  > {
    const conditions = [eq(patientProtocols.status, 'active')];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) return [];
      conditions.push(inArray(patients.organizationId, params.organizationIds));
    }

    const enrollments = await db
      .select({
        patientProtocolId: patientProtocols.id,
        patientId: patientProtocols.patientId,
        organizationId: patients.organizationId,
        templateName: protocolTemplates.name,
        startDate: patientProtocols.startDate,
      })
      .from(patientProtocols)
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .where(and(...conditions));

    if (enrollments.length === 0) return [];

    const rows = await db
      .select({
        id: scheduledProtocolTouchpoints.id,
        patientProtocolId: scheduledProtocolTouchpoints.patientProtocolId,
        scheduledAt: scheduledProtocolTouchpoints.scheduledAt,
        executedAt: scheduledProtocolTouchpoints.executedAt,
        status: scheduledProtocolTouchpoints.status,
        outcome: scheduledProtocolTouchpoints.outcome,
        definitionSnapshot: scheduledProtocolTouchpoints.definitionSnapshot,
      })
      .from(scheduledProtocolTouchpoints)
      .where(
        and(
          inArray(
            scheduledProtocolTouchpoints.patientProtocolId,
            enrollments.map((e) => e.patientProtocolId)
          ),
          gte(scheduledProtocolTouchpoints.scheduledAt, params.start),
          lt(scheduledProtocolTouchpoints.scheduledAt, params.end)
        )
      );

    const byProtocol = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = byProtocol.get(row.patientProtocolId) ?? [];
      list.push(row);
      byProtocol.set(row.patientProtocolId, list);
    }

    return enrollments.map((e) => ({
      ...e,
      touchpoints: (byProtocol.get(e.patientProtocolId) ?? []).map(
        ({ patientProtocolId: _ignored, ...tp }) => tp
      ),
    }));
  }

  async findAllActiveWithDetails(): Promise<
    Array<{
      protocol: PatientProtocol;
      patient: { id: string; firstName: string | null; lastName: string | null; phone: string };
      template: { id: string; name: string; description: string | null };
      stats: {
        total: number;
        completed: number;
        pending: number;
        skipped: number;
        completionRate: number;
      };
      nextTouchpoint: {
        id: string;
        scheduledAt: Date;
        channel: string;
        purpose: string;
        status: string;
      } | null;
      completedTodayTouchpoints: Array<{
        id: string;
        scheduledAt: Date;
        channel: string;
        purpose: string;
        status: string;
      }>;
      pendingTodayTouchpoints: Array<{
        id: string;
        scheduledAt: Date;
        channel: string;
        purpose: string;
        status: string;
      }>;
    }>
  > {
    logger.info('Fetching all active protocols with details');

    // Get all active protocols with patient and template info
    const results = await db
      .select({
        protocol: patientProtocols,
        patient: {
          id: patients.id,
          firstName: patients.firstName,
          lastName: patients.lastName,
          phone: patients.phone,
        },
        template: {
          id: protocolTemplates.id,
          name: protocolTemplates.name,
          description: protocolTemplates.description,
        },
      })
      .from(patientProtocols)
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .where(eq(patientProtocols.status, 'active'))
      .orderBy(desc(patientProtocols.createdAt));

    // Enrich each protocol with stats and next touchpoint
    const enrichedResults = await Promise.all(
      results.map(async (row) => {
        // Get stats
        const stats = await this.getProtocolStats(row.protocol.id);

        // Get next pending touchpoint
        const nextTouchpoints = await db
          .select({
            scheduled: scheduledProtocolTouchpoints,
            touchpoint: protocolTouchpoints,
          })
          .from(scheduledProtocolTouchpoints)
          .leftJoin(
            protocolTouchpoints,
            eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
          )
          .where(
            and(
              eq(scheduledProtocolTouchpoints.patientProtocolId, row.protocol.id),
              eq(scheduledProtocolTouchpoints.status, 'pending')
            )
          )
          .orderBy(scheduledProtocolTouchpoints.scheduledAt)
          .limit(1);

        const nextTouchpoint =
          nextTouchpoints.length > 0
            ? (() => {
                const displayTouchpoint = getDisplayTouchpoint(
                  nextTouchpoints[0].scheduled,
                  nextTouchpoints[0].touchpoint
                );
                return {
                  id: nextTouchpoints[0].scheduled.id,
                  scheduledAt: nextTouchpoints[0].scheduled.scheduledAt,
                  channel: displayTouchpoint.channel || 'sms',
                  purpose: displayTouchpoint.purpose || 'check_in',
                  status: nextTouchpoints[0].scheduled.status,
                };
              })()
            : null;

        // Get touchpoints completed today
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const completedTodayRows = await db
          .select({
            scheduled: scheduledProtocolTouchpoints,
            touchpoint: protocolTouchpoints,
          })
          .from(scheduledProtocolTouchpoints)
          .leftJoin(
            protocolTouchpoints,
            eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
          )
          .where(
            and(
              eq(scheduledProtocolTouchpoints.patientProtocolId, row.protocol.id),
              eq(scheduledProtocolTouchpoints.status, 'completed'),
              gte(scheduledProtocolTouchpoints.executedAt, todayStart)
            )
          )
          .orderBy(scheduledProtocolTouchpoints.scheduledAt);

        const completedTodayTouchpoints = completedTodayRows.map((r) => {
          const displayTouchpoint = getDisplayTouchpoint(r.scheduled, r.touchpoint);
          return {
            id: r.scheduled.id,
            scheduledAt: r.scheduled.scheduledAt,
            channel: displayTouchpoint.channel || 'sms',
            purpose: displayTouchpoint.purpose || 'check_in',
            status: r.scheduled.status,
          };
        });

        // Get ALL pending touchpoints scheduled for today
        const todayEnd = new Date(todayStart);
        todayEnd.setHours(23, 59, 59, 999);
        const pendingTodayRows = await db
          .select({
            scheduled: scheduledProtocolTouchpoints,
            touchpoint: protocolTouchpoints,
          })
          .from(scheduledProtocolTouchpoints)
          .leftJoin(
            protocolTouchpoints,
            eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
          )
          .where(
            and(
              eq(scheduledProtocolTouchpoints.patientProtocolId, row.protocol.id),
              eq(scheduledProtocolTouchpoints.status, 'pending'),
              gte(scheduledProtocolTouchpoints.scheduledAt, todayStart),
              lte(scheduledProtocolTouchpoints.scheduledAt, todayEnd)
            )
          )
          .orderBy(scheduledProtocolTouchpoints.scheduledAt);

        const pendingTodayTouchpoints = pendingTodayRows.map((r) => {
          const displayTouchpoint = getDisplayTouchpoint(r.scheduled, r.touchpoint);
          return {
            id: r.scheduled.id,
            scheduledAt: r.scheduled.scheduledAt,
            channel: displayTouchpoint.channel || 'sms',
            purpose: displayTouchpoint.purpose || 'check_in',
            status: r.scheduled.status,
          };
        });

        return {
          protocol: row.protocol,
          patient: row.patient,
          template: row.template,
          stats,
          nextTouchpoint,
          completedTodayTouchpoints,
          pendingTodayTouchpoints,
        };
      })
    );

    logger.info('Found active protocols', { count: enrichedResults.length });
    return enrichedResults;
  }

  /**
   * Load the patient-specific graph document for editing/visualization
   */
  async getPatientProtocolGraph(
    patientProtocolId: string
  ): Promise<PatientProtocolGraphResponse | null> {
    const protocol = await this.findById(patientProtocolId);
    if (!protocol) {
      return null;
    }

    const touchpoints = await db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .where(eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId))
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);

    const response = buildPatientGraphDocument(protocol, touchpoints);
    const template = await db
      .select({ canvasState: protocolTemplates.canvasState })
      .from(protocolTemplates)
      .where(eq(protocolTemplates.id, protocol.templateId))
      .limit(1);

    if (template[0]?.canvasState && typeof template[0].canvasState === 'object') {
      const canvasState = template[0].canvasState as { x?: number; y?: number; zoom?: number };
      response.graph.viewport = {
        x: Number.isFinite(canvasState.x) ? Number(canvasState.x) : response.graph.viewport.x,
        y: Number.isFinite(canvasState.y) ? Number(canvasState.y) : response.graph.viewport.y,
        zoom: Number.isFinite(canvasState.zoom)
          ? Number(canvasState.zoom)
          : response.graph.viewport.zoom,
      };
    }

    return response;
  }

  /**
   * Save the editable portion of a patient protocol graph.
   * Completed and already-due nodes are immutable history and are preserved as-is.
   */
  async savePatientProtocolGraph(
    patientProtocolId: string,
    graph: ProtocolGraphDocument
  ): Promise<PatientProtocolGraphResponse> {
    const protocol = await this.findById(patientProtocolId);
    if (!protocol) {
      throw new Error('Protocol not found');
    }
    // Saving re-inserts the editable touchpoints as pending; not while an admin
    // has stopped all outreach for the patient (0123).
    await assertPatientOutreachSchedulable(protocol.patientId);

    const normalizedGraph = normalizeGraphDocument(graph);
    validateGraphDocument(normalizedGraph);

    const existingRows = await db
      .select({
        scheduledTouchpoint: scheduledProtocolTouchpoints,
        touchpoint: protocolTouchpoints,
      })
      .from(scheduledProtocolTouchpoints)
      .leftJoin(
        protocolTouchpoints,
        eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id)
      )
      .where(eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId))
      .orderBy(scheduledProtocolTouchpoints.scheduledAt);

    const asOfDate = new Date();
    const existingGraph = buildPatientGraphDocument(protocol, existingRows);
    const existingRowById = new Map(
      existingRows.map((row) => [row.scheduledTouchpoint.id, row] as const)
    );
    const immutableRows = existingRows.filter(
      (row) => !isScheduledTouchpointEditable(row.scheduledTouchpoint, asOfDate)
    );
    const editableRows = existingRows.filter((row) =>
      isScheduledTouchpointEditable(row.scheduledTouchpoint, asOfDate)
    );
    const immutableNodeIds = new Set(immutableRows.map((row) => row.scheduledTouchpoint.id));
    const editableNodeIds = new Set(editableRows.map((row) => row.scheduledTouchpoint.id));

    const immutableNodes = existingGraph.graph.nodes.filter((node) =>
      immutableNodeIds.has(node.id)
    );
    const immutableEdges = existingGraph.graph.edges.filter((edge) =>
      immutableNodeIds.has(edge.targetNodeId)
    );
    const mutableNodes = normalizedGraph.nodes.filter((node) => !immutableNodeIds.has(node.id));
    const mutableEdges = normalizedGraph.edges.filter(
      (edge) => !immutableNodeIds.has(edge.targetNodeId)
    );

    const mergedGraph: ProtocolGraphDocument = {
      nodes: [...immutableNodes, ...mutableNodes],
      edges: [...immutableEdges, ...mutableEdges],
      viewport: normalizedGraph.viewport,
    };

    validateGraphDocument(mergedGraph);

    if (editableRows.length > 0) {
      await db.delete(scheduledProtocolTouchpoints).where(
        and(
          eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId),
          inArray(
            scheduledProtocolTouchpoints.id,
            editableRows.map((row) => row.scheduledTouchpoint.id)
          )
        )
      );
    }

    const mutableOrderedNodes = [...mergedGraph.nodes]
      .filter((node) => !immutableNodeIds.has(node.id))
      .sort(
        (left, right) =>
          computeNodeSortOrder(mergedGraph.nodes, left.id) -
          computeNodeSortOrder(mergedGraph.nodes, right.id)
      );
    const mergedIncomingEdgeByTargetId = new Map(
      mergedGraph.edges.map((edge) => [edge.targetNodeId, edge] as const)
    );
    const persistedScheduledIdByNodeId = new Map<string, string>();

    for (const immutableRow of immutableRows) {
      persistedScheduledIdByNodeId.set(
        immutableRow.scheduledTouchpoint.id,
        immutableRow.scheduledTouchpoint.id
      );
    }

    for (const node of mutableOrderedNodes) {
      persistedScheduledIdByNodeId.set(
        node.id,
        editableNodeIds.has(node.id) ? node.id : randomUUID()
      );
    }

    const scheduledRowsToCreate: NewScheduledProtocolTouchpoint[] = mutableOrderedNodes.map(
      (node) => {
        const existingRow = existingRowById.get(node.id);
        const existingDefinition = existingRow
          ? getTouchpointDefinition(existingRow.scheduledTouchpoint, existingRow.touchpoint)
          : null;
        const incomingEdge = mergedIncomingEdgeByTargetId.get(node.id);
        const dependencyScheduledId = incomingEdge
          ? persistedScheduledIdByNodeId.get(incomingEdge.sourceNodeId) || null
          : null;

        let status: NewScheduledProtocolTouchpoint['status'] = 'pending';
        let isBlocked = Boolean(incomingEdge);
        let blockedReason: string | null = incomingEdge ? 'waiting_for_dependency' : null;

        if (incomingEdge) {
          const sourceRow = existingRowById.get(incomingEdge.sourceNodeId);
          const allowedOutcomes = incomingEdge.whenOutcomes || [];
          const sourceOutcome =
            sourceRow?.scheduledTouchpoint.outcome || sourceRow?.scheduledTouchpoint.status || null;
          const outcomeMatches =
            allowedOutcomes.length === 0 ||
            (sourceOutcome ? allowedOutcomes.includes(sourceOutcome) : false);

          if (sourceRow && sourceRow.scheduledTouchpoint.status === 'completed' && outcomeMatches) {
            isBlocked = false;
            blockedReason = null;
          } else if (
            sourceRow &&
            sourceRow.scheduledTouchpoint.status !== 'pending' &&
            (!outcomeMatches ||
              ['skipped', 'cancelled'].includes(sourceRow.scheduledTouchpoint.status))
          ) {
            status = 'skipped';
            isBlocked = false;
            blockedReason = !outcomeMatches
              ? `outcome_${sourceOutcome || 'unknown'}_not_in_${allowedOutcomes.join(',')}`
              : `dependency_${sourceRow.scheduledTouchpoint.status}`;
          }
        }

        return {
          id: persistedScheduledIdByNodeId.get(node.id),
          patientProtocolId,
          touchpointId: existingDefinition?.templateTouchpointId || null,
          scheduledAt: computeScheduledAtForNode(new Date(protocol.startDate), node),
          status,
          result: existingRow?.scheduledTouchpoint.result || null,
          definitionSnapshot: buildScheduledTouchpointSnapshot(
            {
              ...node,
              sourceType: 'instance',
            },
            {
              templateTouchpointId: existingDefinition?.templateTouchpointId || null,
              dependsOnNodeId: incomingEdge?.sourceNodeId || null,
              whenOutcomes: incomingEdge?.whenOutcomes || null,
            }
          ),
          attemptNumber: existingRow?.scheduledTouchpoint.attemptNumber || 1,
          isBlocked,
          blockedReason,
          dependencyId: dependencyScheduledId,
        };
      }
    );

    if (scheduledRowsToCreate.length > 0) {
      await this.createScheduledTouchpoints(scheduledRowsToCreate);
    }

    const refreshedGraph = await this.getPatientProtocolGraph(patientProtocolId);
    if (!refreshedGraph) {
      throw new Error('Failed to reload patient protocol graph');
    }

    refreshedGraph.graph.viewport = normalizedGraph.viewport;

    return refreshedGraph;
  }

  /**
   * Delete every pending upcoming *call* for a patient (scheduledAt >= now).
   * SMS reminders are left in place. Same hard-delete as `deleteTouchpoint`,
   * so they disappear from the calendar instead of lingering as cancelled.
   */
  async deleteUpcomingPendingCalls(patientId: string): Promise<{ deleted: number }> {
    const now = new Date();
    const rows = await db
      .select({
        id: scheduledProtocolTouchpoints.id,
        definitionSnapshot: scheduledProtocolTouchpoints.definitionSnapshot,
      })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          gte(scheduledProtocolTouchpoints.scheduledAt, now)
        )
      );

    const ids = rows
      .filter((row) => {
        const channel = (row.definitionSnapshot as { channel?: string } | null)?.channel ?? 'call';
        return channel === 'call';
      })
      .map((row) => row.id);

    if (ids.length === 0) return { deleted: 0 };

    await db
      .delete(scheduledProtocolTouchpoints)
      .where(inArray(scheduledProtocolTouchpoints.id, ids));

    logger.info('Deleted upcoming pending calls for patient', { patientId, deleted: ids.length });
    return { deleted: ids.length };
  }

  /**
   * Delete a scheduled touchpoint (only pending ones can be deleted)
   */
  async deleteTouchpoint(touchpointId: string): Promise<{ success: boolean; message: string }> {
    logger.info('Deleting scheduled touchpoint', { touchpointId });

    // First check if the touchpoint exists and is pending
    const existing = await db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, touchpointId))
      .limit(1);

    if (existing.length === 0) {
      return { success: false, message: 'Touchpoint not found' };
    }

    if (existing[0].status !== 'pending') {
      return { success: false, message: 'Only pending touchpoints can be deleted' };
    }

    // Delete the touchpoint
    await db
      .delete(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, touchpointId));

    logger.info('Deleted scheduled touchpoint', { touchpointId });
    return { success: true, message: 'Touchpoint deleted successfully' };
  }

  /**
   * Add a new touchpoint to an existing protocol
   */
  /**
   * Return the patient's active protocol, creating a lightweight shared "ad-hoc"
   * protocol if they have none. Lets individually-scheduled calls (calendar or
   * patient-requested callbacks) attach to something without requiring a
   * clinician to first assign a full protocol.
   */
  async ensureAdHocProtocol(patientId: string): Promise<PatientProtocol> {
    // An admin stopped all outreach for this patient: no new holder protocol,
    // so nothing individually scheduled can attach (PatientOutreachStoppedError).
    await assertPatientOutreachSchedulable(patientId);
    const active = await this.findActiveByPatientId(patientId);
    if (active.length > 0) return active[0];

    // Find or create the single shared ad-hoc template (marked by presetKey).
    const [existingTemplate] = await db
      .select()
      .from(protocolTemplates)
      .where(eq(protocolTemplates.presetKey, 'adhoc'))
      .limit(1);
    let templateId = existingTemplate?.id;
    if (!templateId) {
      const [tpl] = await db
        .insert(protocolTemplates)
        .values({
          name: 'Ad-hoc scheduled calls',
          description:
            'Auto-created holder for individually scheduled calls (calendar / patient-requested callbacks).',
          type: 'custom',
          presetKey: 'adhoc',
          accessScope: 'shared',
          isActive: true,
        })
        .returning();
      templateId = tpl.id;
    }

    const [created] = await db
      .insert(patientProtocols)
      .values({
        patientId,
        templateId,
        startDate: new Date(),
        status: 'active',
        triggerSource: 'ad_hoc_scheduled_call',
      })
      .returning();

    logger.info('Created ad-hoc active protocol for patient', {
      patientId,
      patientProtocolId: created.id,
      templateId,
    });
    return created;
  }

  /**
   * Calls already on the books for a patient on the calendar day of `at`,
   * across every protocol — the cap is per patient, or two protocols could each
   * schedule a full day's worth. Cancelled and skipped release their slot;
   * completed ones do not, since the phone already rang.
   */
  async countCallsOnDay(patientId: string, at: Date): Promise<number> {
    const dayStart = new Date(at.getFullYear(), at.getMonth(), at.getDate());
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);

    const rows = await db
      .select({
        status: scheduledProtocolTouchpoints.status,
        definitionSnapshot: scheduledProtocolTouchpoints.definitionSnapshot,
      })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(
        patientProtocols,
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id)
      )
      .where(
        and(
          eq(patientProtocols.patientId, patientId),
          gte(scheduledProtocolTouchpoints.scheduledAt, dayStart),
          lt(scheduledProtocolTouchpoints.scheduledAt, dayEnd)
        )
      );

    return rows.filter((row) => {
      const channel = (row.definitionSnapshot as { channel?: string } | null)?.channel ?? 'call';
      if (channel !== 'call') return false;
      return row.status !== 'cancelled' && row.status !== 'skipped';
    }).length;
  }

  async addTouchpointToProtocol(
    patientProtocolId: string,
    touchpointData: {
      channel: 'call' | 'sms';
      scheduledAt: Date;
      purpose: string;
      messageTemplate?: string;
      promptOverride?: string;
      callVariant?: string | null;
      /**
       * Skip the per-day call cap. Only for a call that must exist regardless —
       * never for a convenience callback.
       */
      bypassDailyCallLimit?: boolean;
      /**
       * Mark this touchpoint as created while a dev simulated clock was active,
       * so resetting the clock can cancel it (see cancelSimClockCreatedPending).
       * Never set on a production path — a real patient has no simulated clock.
       */
      simClockCreated?: boolean;
    }
  ): Promise<ScheduledProtocolTouchpoint> {
    logger.info('Adding touchpoint to protocol', { patientProtocolId, ...touchpointData });

    // Get the protocol to verify it exists
    const protocol = await this.findById(patientProtocolId);
    if (!protocol) {
      throw new Error('Protocol not found');
    }

    // Same single place for the per-patient outreach stop: while an admin stop
    // is open nothing new goes on this patient's schedule.
    await assertPatientOutreachSchedulable(protocol.patientId);

    // The daily call cap is enforced HERE because this is the single place a
    // touchpoint is ever created. Checking it only at the two booking routes
    // left the cadence orchestrator, the adaptation rules, the med-change
    // safety insert and the yellow-zone recheck all free to push a patient past
    // the limit — the same "one chokepoint" reasoning the weight-log path uses.
    if (touchpointData.channel === 'call' && !touchpointData.bypassDailyCallLimit) {
      const used = await this.countCallsOnDay(protocol.patientId, touchpointData.scheduledAt);
      if (used >= MAX_CALLS_PER_DAY) {
        throw new DailyCallLimitError(protocol.patientId, touchpointData.scheduledAt, used);
      }
    }

    const startDate = new Date(protocol.startDate);
    const scheduledAt = new Date(touchpointData.scheduledAt);
    const minutesFromStart = Math.max(
      0,
      Math.round((scheduledAt.getTime() - startDate.getTime()) / 60000)
    );
    const dayOffset = Math.max(0, Math.floor(minutesFromStart / (24 * 60)));
    const minuteOffset = minutesFromStart - dayOffset * 24 * 60;

    const definitionSnapshot = buildScheduledTouchpointSnapshot({
      id: randomUUID(),
      title: touchpointData.purpose
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (letter) => letter.toUpperCase()),
      channel: touchpointData.channel,
      dayOffset,
      minuteOffset,
      timeOfDay: 'morning',
      purpose: `manual_${touchpointData.purpose}`,
      checklistItems: [],
      messageTemplate: touchpointData.messageTemplate || null,
      promptOverride: touchpointData.promptOverride || null,
      callVariant: touchpointData.callVariant || null,
      layout: { x: dayOffset * 320, y: 0 },
      sourceType: 'instance',
    });

    const [created] = await db
      .insert(scheduledProtocolTouchpoints)
      .values(withTelephonyOffSkip({
        patientProtocolId,
        touchpointId: null,
        scheduledAt: touchpointData.scheduledAt,
        status: 'pending',
        isBlocked: false,
        definitionSnapshot,
        result: {
          manuallyAdded: true,
          ...(touchpointData.simClockCreated ? { simClockCreated: true } : {}),
        },
      }))
      .returning();

    logger.info('Added touchpoint to protocol', {
      patientProtocolId,
      scheduledTouchpointId: created.id,
    });

    return created;
  }

  /**
   * Copy an already-run scheduled touchpoint into a fresh pending row so the
   * same protocol step can run again (the ED teach-back "run again" button).
   *
   * Unlike addTouchpointToProtocol, which builds a bare `manual_` snapshot with
   * no checklist, this keeps the source's template link and definitionSnapshot
   * (purpose, variant, checklist, prompt) so the rerun IS that step. The daily
   * call cap applies exactly as it does there.
   *
   * `skipDailyCap` exists for ONE caller: the dev tester bar's
   * restart-teach-back (`apps/api/src/routes/dev.ts`), and only after it has
   * checked the patient is a resettable TEST patient — testers rerun the same
   * in-ED session many times a day. A grep test
   * (`apps/api/src/routes/__tests__/dev-tester-controls.test.ts`) fails if any
   * other file passes it. Never pass it for a real patient.
   */
  async cloneScheduledTouchpointForRerun(
    sourceScheduledTouchpointId: string,
    scheduledAt: Date,
    options: { skipDailyCap?: boolean } = {}
  ): Promise<ScheduledProtocolTouchpoint> {
    const [source] = await db
      .select()
      .from(scheduledProtocolTouchpoints)
      .where(eq(scheduledProtocolTouchpoints.id, sourceScheduledTouchpointId))
      .limit(1);
    if (!source) {
      throw new Error('Scheduled touchpoint not found');
    }

    const protocol = await this.findById(source.patientProtocolId);
    if (!protocol) {
      throw new Error('Protocol not found');
    }
    await assertPatientOutreachSchedulable(protocol.patientId);

    const snapshot = source.definitionSnapshot as Record<string, unknown> | null;
    // No snapshot (older rows) means the template carries the definition; treat
    // it as a call so the cap is never skipped by accident.
    const channel = typeof snapshot?.channel === 'string' ? snapshot.channel : 'call';
    if (channel === 'call' && options.skipDailyCap !== true) {
      const used = await this.countCallsOnDay(protocol.patientId, scheduledAt);
      if (used >= MAX_CALLS_PER_DAY) {
        throw new DailyCallLimitError(protocol.patientId, scheduledAt, used);
      }
    }

    // Per-attempt markers belong to the source run, not the copy.
    let definitionSnapshot: Record<string, unknown> | null = null;
    if (snapshot) {
      const { missedCallSmsSentAt: _missedCallSmsSentAt, ...rest } = snapshot;
      definitionSnapshot = { ...rest, rerunOf: source.id };
    }

    const [created] = await db
      .insert(scheduledProtocolTouchpoints)
      .values(withTelephonyOffSkip({
        patientProtocolId: source.patientProtocolId,
        touchpointId: source.touchpointId,
        scheduledAt,
        status: 'pending',
        attemptNumber: 1,
        isBlocked: false,
        definitionSnapshot,
        result: { rerunOf: source.id },
      }))
      .returning();

    logger.info('Cloned scheduled touchpoint for rerun', {
      patientProtocolId: source.patientProtocolId,
      sourceScheduledTouchpointId: source.id,
      scheduledTouchpointId: created.id,
      ...(options.skipDailyCap === true ? { skippedDailyCap: true } : {}),
    });

    return created;
  }
}

export const patientProtocolRepository = new PatientProtocolRepository();
