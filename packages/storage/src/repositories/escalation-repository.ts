/**
 * Escalation Repository
 * Database operations for Escalation table
 */

import { eq, ne, and, desc, gte, lt, lte, isNull, isNotNull, inArray, sql } from 'drizzle-orm';
import {
  db,
  escalations,
  escalationNotifications,
  patients,
  type CareSettingType,
  type DispositionOutcome,
  type Escalation,
  type EscalationNotification,
  type EscalationVerificationState,
  type NewEscalation,
} from '../db';
import { createLogger } from '../../../common/src/logger';
import { isWithinCoverageHours } from '../../../common/src/coverage-hours';
import { keepPromiseOnClose } from '../lib/heather-promise-close';

const logger = createLogger('escalation-repository');

export class EscalationRepository {
  /**
   * Create a new escalation
   *
   * Pilot P0-8: rows created outside clinical coverage hours are stamped
   * `afterHours` at the single insertion point, so every creation site (voice
   * tool, SMS listener, weight evaluation) inherits the next-business-day
   * queue flag without duplicating the check.
   */
  async create(data: NewEscalation): Promise<Escalation> {
    logger.info('Creating new escalation', {
      patientId: data.patientId,
      promptType: data.promptType,
      level: data.level,
    });
    const values: NewEscalation = {
      afterHours: data.afterHours ?? !isWithinCoverageHours(new Date()),
      ...data,
    };
    const result = await db.insert(escalations).values(values).returning();
    return result[0];
  }

  /**
   * Pilot P0-7: unacknowledged emergency (P1) escalations created before
   * `cutoff` that have not yet been re-paged. Includes rows whose original
   * page failed — those are exactly the ones the SLA sweep must retry.
   *
   * Retained for the pre-V2 one-shot sweep; delegates to the generalized
   * finder below. New code should call `findEscalationsPastNotifyThreshold`.
   */
  async findEmergenciesNeedingRepage(cutoff: Date): Promise<Escalation[]> {
    return this.findEscalationsPastNotifyThreshold('emergency', cutoff, {
      excludeRepaged: true,
    });
  }

  /**
   * SLA cadence V2: unacknowledged escalations of `level` created at or before
   * `cutoff`. The caller derives the cutoff per level from the priority policy
   * (renotify interval for P1, SLA breach for P2/P3) and then decides per row
   * whether another notification is actually due by reading the notification
   * log — this query is only the cheap indexed pre-filter.
   *
   * `excludeRepaged` preserves the one-shot semantics the pre-V2 sweep needs;
   * the V2 cadence leaves it off because `repagedAt` no longer bounds it.
   */
  async findEscalationsPastNotifyThreshold(
    level: 'moderate' | 'urgent' | 'emergency',
    cutoff: Date,
    opts?: { excludeRepaged?: boolean }
  ): Promise<Escalation[]> {
    const conditions = [
      eq(escalations.level, level),
      eq(escalations.status, 'unreviewed'),
      isNull(escalations.acknowledgedAt),
      lte(escalations.createdAt, cutoff),
    ];
    if (opts?.excludeRepaged) {
      conditions.push(isNull(escalations.repagedAt));
    }
    return db
      .select()
      .from(escalations)
      .where(and(...conditions))
      .orderBy(escalations.createdAt);
  }

  /**
   * Claim an escalation for re-page (one-shot). Returns the row when this
   * caller won the claim; undefined when another sweep already claimed it.
   */
  async markRepaged(id: string, at: Date = new Date()): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({ repagedAt: at })
      .where(and(eq(escalations.id, id), isNull(escalations.repagedAt)))
      .returning();
    return result[0];
  }


  /**
   * Get all escalations with optional filtering
   */
  async findAll(filters?: {
    status?: 'unreviewed' | 'reviewed' | 'resolved';
    level?: 'moderate' | 'urgent' | 'emergency';
    patientId?: string;
    reviewedByUserId?: string;
    /**
     * Org isolation (PACE tenancy): restrict to escalations whose patient
     * belongs to one of these organizations. undefined = unscoped (legacy);
     * [] = scoped user with no orgs → matches nothing (never leaks cross-org).
     */
    organizationIds?: string[];
  }): Promise<Escalation[]> {
    const conditions = [];

    if (filters?.status) {
      conditions.push(eq(escalations.status, filters.status));
    }
    if (filters?.level) {
      conditions.push(eq(escalations.level, filters.level));
    }
    if (filters?.patientId) {
      conditions.push(eq(escalations.patientId, filters.patientId));
    }
    if (filters?.reviewedByUserId) {
      conditions.push(eq(escalations.reviewedByUserId, filters.reviewedByUserId));
    }
    if (filters?.organizationIds) {
      if (filters.organizationIds.length === 0) {
        // Deny scope (org isolation: user has no org assignment) — match nothing.
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            escalations.patientId,
            db
              .select({ id: patients.id })
              .from(patients)
              .where(inArray(patients.organizationId, filters.organizationIds))
          )
        );
      }
    }

    let query = db.select().from(escalations);
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }

    return query.orderBy(desc(escalations.createdAt)) as Promise<Escalation[]>;
  }

  /**
   * Get escalations for a patient
   */
  async findByPatientId(patientId: string): Promise<Escalation[]> {
    return db
      .select()
      .from(escalations)
      .where(eq(escalations.patientId, patientId))
      .orderBy(desc(escalations.createdAt));
  }

  async findByTranscriptId(transcriptId: string): Promise<Escalation[]> {
    return db
      .select()
      .from(escalations)
      .where(eq(escalations.transcriptId, transcriptId))
      .orderBy(desc(escalations.createdAt));
  }

  /**
   * Find the most recent matching escalation created on or after the provided date.
   * Used to suppress duplicate alerts when the same incident is repeated in one session.
   */
  async findRecentMatching(params: {
    patientId: string;
    promptType: string;
    level: 'moderate' | 'urgent' | 'emergency';
    since: Date;
  }): Promise<Escalation | undefined> {
    const result = await db
      .select()
      .from(escalations)
      .where(
        and(
          eq(escalations.patientId, params.patientId),
          eq(escalations.promptType, params.promptType),
          eq(escalations.level, params.level),
          gte(escalations.createdAt, params.since)
        )
      )
      .orderBy(desc(escalations.createdAt))
      .limit(1);

    return result[0];
  }

  /**
   * Fetch all escalations for a patient created on or after `since`, newest
   * first. Used by category-aware dedup, which clusters re-worded promptTypes
   * onto a clinical category and compares levels in the triage layer (storage
   * stays free of clinical-category knowledge).
   */
  async findRecentForPatient(params: {
    patientId: string;
    since: Date;
  }): Promise<Escalation[]> {
    return db
      .select()
      .from(escalations)
      .where(
        and(
          eq(escalations.patientId, params.patientId),
          gte(escalations.createdAt, params.since)
        )
      )
      .orderBy(desc(escalations.createdAt));
  }

  /**
   * Get escalation by ID
   */
  async findById(id: string): Promise<Escalation | undefined> {
    const result = await db.select().from(escalations).where(eq(escalations.id, id)).limit(1);
    return result[0];
  }

  /**
   * Record that the patient says this concern is now sorted.
   *
   * Deliberately does NOT touch `status`. The escalation stays in the care team's
   * queue until a human confirms — this only stamps the claim, the patient's own
   * words, and which call they said it on, so a care manager can read the
   * exchange before closing it.
   */
  async recordPatientReportedResolution(
    id: string,
    input: { note: string; transcriptId?: string | null }
  ): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({
        patientReportedResolvedAt: new Date(),
        patientReportedResolutionNote: input.note,
        patientReportedResolutionTranscriptId: input.transcriptId ?? null,
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /**
   * Escalations a patient has said are sorted but nobody has confirmed yet —
   * the care-manager confirmation queue.
   */
  async findAwaitingResolutionConfirmation(patientId?: string): Promise<Escalation[]> {
    const conditions = [
      isNotNull(escalations.patientReportedResolvedAt),
      ne(escalations.status, 'resolved'),
    ];
    if (patientId) conditions.push(eq(escalations.patientId, patientId));
    return db
      .select()
      .from(escalations)
      .where(and(...conditions))
      .orderBy(desc(escalations.patientReportedResolvedAt));
  }

  /**
   * Append a system annotation to an escalation's reviewer notes WITHOUT
   * touching status/reviewedAt (CC-9: e.g. 'transfer_initiated' when the live
   * call was redirected to a human for this concern).
   */
  async appendSystemNote(id: string, note: string): Promise<Escalation | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    const stamped = `[${new Date().toISOString()}] ${note}`;
    const combined = existing.reviewerNotes ? `${existing.reviewerNotes}\n${stamped}` : stamped;
    const result = await db
      .update(escalations)
      .set({ reviewerNotes: combined })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  async mergeEncounterEvidence(
    id: string,
    evidence: { reason: string; patientMessage?: string; aiResponse?: string }
  ): Promise<Escalation | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    const appendUnique = (current: string | null | undefined, next: string | undefined) => {
      if (!next?.trim() || current?.includes(next.trim())) return current;
      return current ? `${current}\nAssociated finding: ${next.trim()}` : next.trim();
    };
    const result = await db
      .update(escalations)
      .set({
        reason: appendUnique(existing.reason, evidence.reason) ?? existing.reason,
        patientMessage: appendUnique(existing.patientMessage, evidence.patientMessage),
        aiResponse: appendUnique(existing.aiResponse, evidence.aiResponse),
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  async markSupersededBy(id: string, higherEscalationId: string): Promise<Escalation | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    const note = `[${new Date().toISOString()}] Consolidated into higher-severity escalation ${higherEscalationId}.`;
    const result = await db
      .update(escalations)
      .set({
        status: 'resolved',
        reviewedAt: new Date(),
        reviewerNotes: existing.reviewerNotes ? `${existing.reviewerNotes}\n${note}` : note,
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  async upgradeEncounterEscalation(
    id: string,
    data: Pick<NewEscalation, 'promptType' | 'level' | 'reason' | 'patientMessage' | 'aiResponse'> &
      Partial<Pick<NewEscalation, 'patientDestination'>>
  ): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({
        ...data,
        notificationStatus: 'pending',
      })
      .where(and(eq(escalations.id, id), eq(escalations.status, 'unreviewed')))
      .returning();
    return result[0];
  }

  /**
   * Mark escalation as reviewed
   */
  async markAsReviewed(id: string, notes?: string, userId?: string): Promise<Escalation> {
    logger.info('Marking escalation as reviewed', { id, userId });
    const result = await db
      .update(escalations)
      .set({
        status: 'reviewed',
        reviewedAt: new Date(),
        reviewerNotes: notes,
        reviewedByUserId: userId,
      })
      .where(eq(escalations.id, id))
      .returning();
    // ED transitions (ADD-A2 §3): a person picked this up, so the promise
    // Heather made when she handed it off is kept. Flag-gated, exactly-once at
    // the SQL level, and swallowed — it cannot fail the review.
    await keepPromiseOnClose('escalation', id);
    return result[0];
  }

  /**
   * Mark escalation as resolved
   */
  async markAsResolved(id: string, notes?: string, userId?: string): Promise<Escalation> {
    logger.info('Marking escalation as resolved', { id, userId });
    const result = await db
      .update(escalations)
      .set({
        status: 'resolved',
        reviewedAt: new Date(),
        reviewerNotes: notes,
        reviewedByUserId: userId,
      })
      .where(eq(escalations.id, id))
      .returning();
    await keepPromiseOnClose('escalation', id);
    return result[0];
  }

  /**
   * Update escalation status
   */
  async updateStatus(
    id: string,
    status: 'unreviewed' | 'reviewed' | 'resolved',
    notes?: string
  ): Promise<Escalation> {
    logger.info('Updating escalation status', { id, status });
    const updateData: any = { status };

    if (status === 'reviewed' || status === 'resolved') {
      updateData.reviewedAt = new Date();
    }

    if (notes) {
      updateData.reviewerNotes = notes;
    }

    const result = await db
      .update(escalations)
      .set(updateData)
      .where(eq(escalations.id, id))
      .returning();
    if (status === 'reviewed' || status === 'resolved') {
      await keepPromiseOnClose('escalation', id);
    }
    return result[0];
  }

  /**
   * Record the RN's escalation-precision label (clinically warranted or not).
   * This single action labels our precision metric per the pilot Operator
   * Journey. Also stamps acknowledgment if not already acknowledged.
   */
  async setPrecisionLabel(
    id: string,
    clinicallyWarranted: boolean,
    userId?: string
  ): Promise<Escalation> {
    logger.info('Labeling escalation precision', { id, clinicallyWarranted, userId });
    const existing = await db.select().from(escalations).where(eq(escalations.id, id)).limit(1);
    const result = await db
      .update(escalations)
      .set({
        clinicallyWarranted,
        // Labeling implies the RN has seen it — stamp ack if first time.
        acknowledgedAt: existing[0]?.acknowledgedAt ?? new Date(),
        acknowledgedByUserId: existing[0]?.acknowledgedByUserId ?? userId,
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /**
   * Stamp acknowledgment (first time a clinician opens the escalation). Powers
   * the "time from red-flag utterance to clinician acknowledgment" metric.
   * Idempotent — only sets on the first acknowledgment.
   */
  async acknowledge(id: string, userId?: string): Promise<Escalation> {
    const existing = await db.select().from(escalations).where(eq(escalations.id, id)).limit(1);
    if (existing[0]?.acknowledgedAt) return existing[0];
    const result = await db
      .update(escalations)
      .set({ acknowledgedAt: new Date(), acknowledgedByUserId: userId })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /**
   * Update escalation level.
   *
   * Returns both the updated row and whether this change ESCALATED to emergency
   * from a lower level, so the caller can re-page the on-call RN — fixing the
   * bug where a moderate→emergency upgrade never re-notified clinicians.
   */
  async updateLevel(
    id: string,
    level: 'moderate' | 'urgent' | 'emergency'
  ): Promise<{ escalation: Escalation; escalatedToEmergency: boolean }> {
    const existing = await db.select().from(escalations).where(eq(escalations.id, id)).limit(1);
    const previousLevel = existing[0]?.level;
    const result = await db
      .update(escalations)
      .set({ level, levelUpdatedByCm: true })
      .where(eq(escalations.id, id))
      .returning();
    const escalatedToEmergency = level === 'emergency' && previousLevel !== 'emergency';
    if (escalatedToEmergency) {
      logger.warn('Escalation upgraded to emergency — caller should re-page on-call RN', {
        id,
        previousLevel,
      });
    }
    return { escalation: result[0], escalatedToEmergency };
  }

  /**
   * Record whether the on-call clinician page (SMS) was delivered, so a silently
   * dropped notification is visible on the dashboard instead of vanishing.
   */
  async setNotificationStatus(
    id: string,
    notificationStatus: 'pending' | 'sent' | 'failed' | 'skipped',
    /**
     * ED pilot program (0120): why nobody was paged on purpose. Written only
     * with 'skipped'; any other status clears it, so a later real page that
     * lands never keeps a stale "not paged" reason.
     */
    skipReason?: 'outside_hours' | 'no_ed_roster' | null
  ): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({
        notificationStatus,
        notificationSkipReason: notificationStatus === 'skipped' ? (skipReason ?? null) : null,
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  async linkConcern(id: string, concernId: string): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({ concernId })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /**
   * Find all unreviewed escalations
   */
  async findUnreviewed(): Promise<Escalation[]> {
    return this.findAll({ status: 'unreviewed' });
  }

  /** Ids only of every unreviewed escalation (cheap; for the cross-process event bridge). */
  async findUnreviewedIds(): Promise<string[]> {
    const rows = await db
      .select({ id: escalations.id })
      .from(escalations)
      .where(eq(escalations.status, 'unreviewed'));
    return rows.map((row) => row.id);
  }

  /**
   * Get escalation statistics
   */
  async getStatistics(): Promise<{
    total: number;
    byLevel: Record<string, number>;
    byStatus: Record<string, number>;
  }> {
    const results = await db.select().from(escalations);

    const byLevel: Record<string, number> = {};
    const byStatus: Record<string, number> = {};

    results.forEach((escalation) => {
      byLevel[escalation.level] = (byLevel[escalation.level] || 0) + 1;
      byStatus[escalation.status] = (byStatus[escalation.status] || 0) + 1;
    });

    return {
      total: results.length,
      byLevel,
      byStatus,
    };
  }

  /* ---------------------------------------------------------------------
   * Notification log (SLA cadence V2, migration 0070)
   * ------------------------------------------------------------------ */

  /**
   * Cadence state for one escalation: how many notifications have been sent
   * and when the last one went out. The sweep uses this to decide whether the
   * next notification is due without keeping any state of its own.
   */
  async getNotificationState(
    escalationId: string
  ): Promise<{ count: number; lastSentAt: Date | null; maxTier: number }> {
    const rows = await db
      .select({ sentAt: escalationNotifications.sentAt, tier: escalationNotifications.tier })
      .from(escalationNotifications)
      .where(eq(escalationNotifications.escalationId, escalationId))
      .orderBy(desc(escalationNotifications.sentAt));
    return {
      count: rows.length,
      lastSentAt: rows[0]?.sentAt ?? null,
      maxTier: rows.reduce((max, r) => Math.max(max, r.tier ?? 0), 0),
    };
  }

  /**
   * Claim the next notification slot for an escalation, BEFORE sending.
   *
   * The unique (escalationId, sequence) index makes this first-writer-wins:
   * a concurrent sweep computing the same `sequence` gets a duplicate-key
   * error and receives undefined, so it skips instead of double-paging. The
   * row is inserted 'pending' and settled by `settleNotification` once the
   * send resolves.
   */
  async claimNotification(entry: {
    escalationId: string;
    sequence: number;
    kind: 'initial' | 'renotify' | 'tier_advance';
    channel: 'sms' | 'voice' | 'dashboard';
    tier?: number;
    sentAt?: Date;
  }): Promise<EscalationNotification | undefined> {
    try {
      const result = await db
        .insert(escalationNotifications)
        .values({
          escalationId: entry.escalationId,
          sequence: entry.sequence,
          kind: entry.kind,
          channel: entry.channel,
          tier: entry.tier ?? 0,
          sentAt: entry.sentAt ?? new Date(),
          deliveryStatus: 'pending',
        })
        .onConflictDoNothing()
        .returning();
      return result[0];
    } catch (error) {
      logger.error('Failed to claim escalation notification slot', error, {
        escalationId: entry.escalationId,
        sequence: entry.sequence,
      });
      return undefined;
    }
  }

  /** Record the outcome of a claimed notification once the send resolves. */
  async settleNotification(
    id: string,
    deliveryStatus: 'sent' | 'failed' | 'skipped',
    recipientSummary?: string
  ): Promise<void> {
    await db
      .update(escalationNotifications)
      .set({ deliveryStatus, recipientSummary })
      .where(eq(escalationNotifications.id, id));
  }

  /** Full notification history for one escalation (audit trail / dashboard). */
  async listNotifications(escalationId: string): Promise<EscalationNotification[]> {
    return db
      .select()
      .from(escalationNotifications)
      .where(eq(escalationNotifications.escalationId, escalationId))
      .orderBy(escalationNotifications.sentAt);
  }

  /* ---------------------------------------------------------------------
   * Disposition routing + verification loop (migration 0078)
   * ------------------------------------------------------------------ */

  /**
   * Persist Heather's destination recommendation. Never overwrites a
   * recommendation once the care team has set `actualDisposition` — the
   * recommendation is training data and must stay what it was at decision time.
   */
  async setDispositionRecommendation(
    id: string,
    input: {
      recommendedDisposition: CareSettingType;
      recommendedCareSettingId?: string | null;
      rationale?: string | null;
    }
  ): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({
        recommendedDisposition: input.recommendedDisposition,
        recommendedCareSettingId: input.recommendedCareSettingId ?? null,
        recommendedDispositionRationale: input.rationale ?? null,
      })
      .where(and(eq(escalations.id, id), isNull(escalations.actualDisposition)))
      .returning();
    return result[0];
  }

  /**
   * The care team's one-tap choice (accept or override). Leaves
   * `recommendedDisposition` intact by design. Does NOT touch
   * `verificationState` — that belongs to the verification chokepoint.
   */
  async setActualDisposition(
    id: string,
    input: {
      actualDisposition: CareSettingType;
      actualCareSettingId?: string | null;
      userId?: string | null;
      at?: Date;
    }
  ): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({
        actualDisposition: input.actualDisposition,
        actualCareSettingId: input.actualCareSettingId ?? null,
        dispositionSetAt: input.at ?? new Date(),
        dispositionSetByUserId: input.userId ?? null,
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /** What actually happened at the destination, and how we learned it. */
  async setDispositionOutcome(
    id: string,
    input: {
      outcome: DispositionOutcome;
      confirmedVia: 'callback' | 'care_team' | 'record';
      at?: Date;
    }
  ): Promise<Escalation | undefined> {
    const result = await db
      .update(escalations)
      .set({
        dispositionOutcome: input.outcome,
        dispositionConfirmedAt: input.at ?? new Date(),
        dispositionConfirmedVia: input.confirmedVia,
      })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /**
   * RAW state write. The ONLY legitimate caller is
   * packages/triage/src/escalation-verification.ts, which owns the state
   * machine (allowed transitions, side effects, attempt log). Everything else
   * goes through that module.
   *
   * `expectedFrom` makes the write compare-and-set so two sweeps racing on the
   * same escalation can't both advance it; undefined = unconditional.
   */
  async setVerificationState(
    id: string,
    state: EscalationVerificationState,
    opts?: { expectedFrom?: EscalationVerificationState; at?: Date }
  ): Promise<Escalation | undefined> {
    const conditions = [eq(escalations.id, id)];
    if (opts?.expectedFrom) conditions.push(eq(escalations.verificationState, opts.expectedFrom));
    const result = await db
      .update(escalations)
      .set({ verificationState: state, verificationStateUpdatedAt: opts?.at ?? new Date() })
      .where(and(...conditions))
      .returning();
    return result[0];
  }

  /** Append one entry to the verification attempt log (jsonb array). */
  async appendVerificationAttempt(
    id: string,
    attempt: { at: string; kind: string; outcome: string; note?: string | null }
  ): Promise<Escalation | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    const log = Array.isArray(existing.verificationAttempts)
      ? (existing.verificationAttempts as unknown[])
      : [];
    const result = await db
      .update(escalations)
      .set({ verificationAttempts: [...log, attempt] })
      .where(eq(escalations.id, id))
      .returning();
    return result[0];
  }

  /**
   * Escalations sitting in `state`, oldest transition first. Optional
   * `transitionedBefore` = only rows whose state changed at or before that
   * instant (the sweep's "window elapsed" pre-filter).
   */
  async findByVerificationState(
    state: EscalationVerificationState,
    opts?: { transitionedBefore?: Date; limit?: number }
  ): Promise<Escalation[]> {
    const conditions = [eq(escalations.verificationState, state)];
    if (opts?.transitionedBefore) {
      conditions.push(lte(escalations.verificationStateUpdatedAt, opts.transitionedBefore));
    }
    const query = db
      .select()
      .from(escalations)
      .where(and(...conditions))
      .orderBy(escalations.verificationStateUpdatedAt);
    return opts?.limit ? query.limit(opts.limit) : query;
  }

  /**
   * Metric feed: escalations created in [start, end), optionally restricted to
   * patients in the given organizations (undefined = unscoped, [] = none).
   * Returns full rows; the metric module does the counting so the definitions
   * live in one tested place.
   */
  async findInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<Escalation[]> {
    const conditions = [gte(escalations.createdAt, params.start), lt(escalations.createdAt, params.end)];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            escalations.patientId,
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
      .from(escalations)
      .where(and(...conditions))
      .orderBy(escalations.createdAt);
  }

  /** Convenience count per disposition outcome for a period (unscoped or org-scoped). */
  async countByDispositionOutcome(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<Record<DispositionOutcome, number>> {
    const rows = await this.findInPeriod(params);
    const counts = {
      seen_same_day: 0,
      treat_and_release: 0,
      admitted: 0,
      no_show: 0,
      resolved_no_visit: 0,
      pending: 0,
    } satisfies Record<DispositionOutcome, number>;
    for (const row of rows) counts[row.dispositionOutcome] += 1;
    return counts;
  }
}

export const escalationRepository = new EscalationRepository();
