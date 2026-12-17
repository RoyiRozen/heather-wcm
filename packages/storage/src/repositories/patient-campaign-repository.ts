/**
 * Patient Campaign Repository
 * Manages campaign assignments and scheduled interventions
 */

import { asc, eq, inArray, isNull, lte, and } from 'drizzle-orm';
import {
  patientCampaigns,
  scheduledInterventions,
  patients,
  type NewPatientCampaign,
  type PatientCampaign,
  type ScheduledIntervention,
  type NewScheduledIntervention,
  type Patient,
  db,
} from '../db';
import { createLogger } from '../../../common/src/logger';
import { assertPatientOutreachSchedulable } from '../lib/patient-outreach-stop';

const logger = createLogger('patient-campaign-repository');

type AssignInput = Omit<NewPatientCampaign, 'id' | 'createdAt' | 'updatedAt' | 'currentStepIndex' | 'status'> & {
  status?: PatientCampaign['status'];
};

export class PatientCampaignRepository {
  async assignCampaign(input: AssignInput): Promise<PatientCampaign> {
    // A campaign is scheduled outreach: not while an admin has stopped all
    // outreach for the patient (PatientOutreachStoppedError, 0123).
    await assertPatientOutreachSchedulable(input.patientId);
    logger.info('Assigning campaign to patient', { patientId: input.patientId, campaignId: input.campaignId });

    const [record] = await db
      .insert(patientCampaigns)
      .values({
        patientId: input.patientId,
        campaignId: input.campaignId,
        startDate: input.startDate,
        assignedBy: input.assignedBy,
        status: input.status ?? 'active',
      })
      .returning();

    return record;
  }

  async findById(id: string): Promise<PatientCampaign | undefined> {
    const result = await db.select().from(patientCampaigns).where(eq(patientCampaigns.id, id)).limit(1);
    return result[0];
  }

  async findByPatientId(patientId: string): Promise<PatientCampaign[]> {
    return db
      .select()
      .from(patientCampaigns)
      .where(eq(patientCampaigns.patientId, patientId))
      .orderBy(asc(patientCampaigns.createdAt));
  }

  /**
   * "Stop all outreach" for one patient (0123): every active or paused campaign
   * becomes 'stopped' and its pending interventions 'cancelled', in one
   * transaction. The due query only fires interventions of active campaigns, so
   * the status flip alone stops them; cancelling keeps the record honest.
   */
  async stopAllForPatient(patientId: string): Promise<{ campaigns: number; interventions: number }> {
    return db.transaction(async (tx) => {
      const stopped = await tx
        .update(patientCampaigns)
        .set({ status: 'stopped', updatedAt: new Date() })
        .where(and(eq(patientCampaigns.patientId, patientId), inArray(patientCampaigns.status, ['active', 'paused'])))
        .returning({ id: patientCampaigns.id });
      if (stopped.length === 0) return { campaigns: 0, interventions: 0 };
      const cancelled = await tx
        .update(scheduledInterventions)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            inArray(
              scheduledInterventions.patientCampaignId,
              stopped.map((c) => c.id)
            ),
            eq(scheduledInterventions.status, 'pending')
          )
        )
        .returning({ id: scheduledInterventions.id });
      return { campaigns: stopped.length, interventions: cancelled.length };
    });
  }

  async updateStatus(id: string, status: PatientCampaign['status']): Promise<PatientCampaign> {
    const [record] = await db
      .update(patientCampaigns)
      .set({ status, updatedAt: new Date() })
      .where(eq(patientCampaigns.id, id))
      .returning();

    if (!record) {
      throw new Error(`Patient campaign not found: ${id}`);
    }

    return record;
  }

  async updateCurrentStep(id: string, currentStepIndex: number): Promise<PatientCampaign> {
    const [record] = await db
      .update(patientCampaigns)
      .set({ currentStepIndex, updatedAt: new Date() })
      .where(eq(patientCampaigns.id, id))
      .returning();

    if (!record) {
      throw new Error(`Patient campaign not found: ${id}`);
    }

    return record;
  }

  async addScheduledInterventions(
    patientCampaignId: string,
    interventions: Array<
      Omit<NewScheduledIntervention, 'id' | 'createdAt' | 'updatedAt' | 'patientCampaignId'>
    >
  ): Promise<ScheduledIntervention[]> {
    if (interventions.length === 0) return [];

    const rows = interventions.map((intervention) => ({
      ...intervention,
      patientCampaignId,
    }));

    return db.insert(scheduledInterventions).values(rows).returning();
  }

  async findScheduledInterventions(patientCampaignId: string): Promise<ScheduledIntervention[]> {
    return db
      .select()
      .from(scheduledInterventions)
      .where(eq(scheduledInterventions.patientCampaignId, patientCampaignId))
      .orderBy(asc(scheduledInterventions.scheduledAt));
  }

  async findScheduledInterventionsByIds(ids: string[]): Promise<ScheduledIntervention[]> {
    if (ids.length === 0) return [];
    return db
      .select()
      .from(scheduledInterventions)
      .where(inArray(scheduledInterventions.id, ids))
      .orderBy(asc(scheduledInterventions.scheduledAt));
  }

  async updateScheduledIntervention(
    id: string,
    updates: Partial<
      Pick<ScheduledIntervention, 'status' | 'executedAt' | 'result' | 'scheduledAt'>
    >
  ): Promise<ScheduledIntervention> {
    const [record] = await db
      .update(scheduledInterventions)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(scheduledInterventions.id, id))
      .returning();

    if (!record) {
      throw new Error(`Scheduled intervention not found: ${id}`);
    }

    return record;
  }

  async rescheduleIntervention(id: string, scheduledAt: Date): Promise<ScheduledIntervention> {
    logger.info('Rescheduling campaign intervention', { id, scheduledAt });
    return this.updateScheduledIntervention(id, { scheduledAt });
  }

  /**
   * Claim a pending, unsent intervention before sending it. Two passes can run
   * at once (the Vercel cron and the in-process scheduler, or two containers
   * during a deploy); both used to read the same row as due and both sent it,
   * because the row was only marked after the send. Stamping executedAt only
   * where it is still empty lets exactly one of them win. Same rule as
   * claimTouchpointForSend. Returns false when another pass already has it.
   */
  async claimInterventionForSend(id: string): Promise<boolean> {
    const rows = await db
      .update(scheduledInterventions)
      .set({ executedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(scheduledInterventions.id, id),
          eq(scheduledInterventions.status, 'pending'),
          isNull(scheduledInterventions.executedAt)
        )
      )
      .returning({ id: scheduledInterventions.id });
    return rows.length > 0;
  }

  async findDueInterventions(asOfDate: Date = new Date()): Promise<
    Array<{
      intervention: ScheduledIntervention;
      patientCampaign: PatientCampaign;
      patient: Patient;
    }>
  > {
    return db
      .select({
        intervention: scheduledInterventions,
        patientCampaign: patientCampaigns,
        patient: patients,
      })
      .from(scheduledInterventions)
      .innerJoin(patientCampaigns, eq(scheduledInterventions.patientCampaignId, patientCampaigns.id))
      .innerJoin(patients, eq(patientCampaigns.patientId, patients.id))
      .where(
        and(
          eq(scheduledInterventions.status, 'pending'),
          // Skip interventions another pass has claimed and is sending right now.
          isNull(scheduledInterventions.executedAt),
          lte(scheduledInterventions.scheduledAt, asOfDate),
          eq(patientCampaigns.status, 'active')
        )
      )
      .orderBy(asc(scheduledInterventions.scheduledAt));
  }

  async findNextPendingCallInterventionForPatient(
    patientId: string
  ): Promise<ScheduledIntervention | null> {
    const rows = await db
      .select({ intervention: scheduledInterventions })
      .from(scheduledInterventions)
      .innerJoin(patientCampaigns, eq(scheduledInterventions.patientCampaignId, patientCampaigns.id))
      .where(
        and(
          eq(patientCampaigns.patientId, patientId),
          eq(patientCampaigns.status, 'active'),
          eq(scheduledInterventions.status, 'pending'),
          eq(scheduledInterventions.type, 'call'),
          // Nov 23, 2026 (code review): never a row a pass has already claimed
          // (executedAt stamped); a patient's callback moved onto it would never
          // be dialed, because the executor skips claimed rows.
          isNull(scheduledInterventions.executedAt)
        )
      )
      .orderBy(asc(scheduledInterventions.scheduledAt));

    return rows[0]?.intervention || null;
  }
}

export const patientCampaignRepository = new PatientCampaignRepository();
