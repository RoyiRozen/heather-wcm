/**
 * Patient Repository
 * Database operations for Patient table
 */

import { eq, inArray, isNotNull, isNull, desc, and, ilike, or, max, sql } from 'drizzle-orm';
import {
  db, patients, phoneNumberChanges,
  messages, transcripts, escalations, weightLogs,
  patientMemoryV2Runs, patientMemoryEvents, patientMemoryTopicState, patientConversationLoops,
  devPatientTimeOverrides, devPatientStateCheckpoints,
  medications, medicationChanges, pendingItems, appointments, scheduledAppointments,
  aiInteractions, callRecords, streamingSessions, motivationProfiles, patientCampaigns,
  patientProtocols, scheduledProtocolTouchpoints, protocolTouchpoints, interactionChecklists, escalationEvents,
  protocolTemplates,
  hfPatientProfiles, patientStatusSummaryRuns,
  conversationAuditFindings, conversationAuditRuns, conversationTriageDecisions,
  callOutcomes, consentAuditLog,
  type Patient, type NewPatient,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('patient-repository');

/** How many rows sharing one phone are considered for an inbound text. */
const INBOUND_PHONE_CANDIDATE_LIMIT = 25;

/** Which patient an inbound text from a phone belongs to (findBestByPhoneForInbound). */
export interface InboundPhoneMatch {
  patient: Patient;
  /** Patients whose `phone` equals the sender's (capped at INBOUND_PHONE_CANDIDATE_LIMIT). */
  candidateCount: number;
  candidateIds: string[];
  /** 'only_match' = one patient has the phone, returned as findByPhone would. */
  resolvedBy: 'only_match' | 'last_outbound_sms' | 'newest_row';
}

/**
 * Pure: among several patients sharing one phone, the one we texted most
 * recently; with no outbound text on record for any of them, the newest row.
 * `candidates` must be ordered newest row first (ties keep that order).
 */
export function pickInboundPatientForSharedPhone<T extends { id: string }>(
  candidates: T[],
  lastOutboundSms: Array<{ patientId: string; at: Date | string | null | undefined }>
): { patient: T; resolvedBy: 'last_outbound_sms' | 'newest_row' } {
  const latestByPatient = new Map<string, number>();
  for (const row of lastOutboundSms) {
    const at = row.at == null ? NaN : new Date(row.at).getTime();
    if (!Number.isFinite(at)) continue;
    latestByPatient.set(row.patientId, Math.max(at, latestByPatient.get(row.patientId) ?? -Infinity));
  }
  let best: T | undefined;
  let bestAt = -Infinity;
  for (const candidate of candidates) {
    const at = latestByPatient.get(candidate.id);
    if (at !== undefined && at > bestAt) {
      best = candidate;
      bestAt = at;
    }
  }
  return best ? { patient: best, resolvedBy: 'last_outbound_sms' } : { patient: candidates[0], resolvedBy: 'newest_row' };
}

export class PatientRepository {
  /**
   * Find patient by phone number
   */
  async findByPhone(phone: string): Promise<Patient | undefined> {
    const result = await db.select().from(patients).where(eq(patients.phone, phone)).limit(1);
    return result[0];
  }

  /**
   * Dec 16, 2026: true when any patient row on this exact phone has opted out
   * (STOP). The /try heads-up text goes to a tester's own number, which is on
   * no test patient row, so it checks the number itself. Read only.
   */
  async hasOptedOutPhone(phone: string): Promise<boolean> {
    const result = await db
      .select({ id: patients.id })
      .from(patients)
      .where(and(eq(patients.phone, phone), isNotNull(patients.optOutAt)))
      .limit(1);
    return result.length > 0;
  }

  /**
   * Find patient by MRN
   */
  async findByMrn(mrn: string): Promise<Patient | undefined> {
    const result = await db.select().from(patients).where(eq(patients.mrn, mrn)).limit(1);
    return result[0];
  }

  /**
   * Find patient by ID
   */
  async findById(id: string): Promise<Patient | undefined> {
    const result = await db.select().from(patients).where(eq(patients.id, id)).limit(1);
    return result[0];
  }

  /**
   * The patient's simulated "now" if a dev time override is set, else null.
   * Dev/testing only — the override table is empty in production. Used to stamp
   * escalations (and their derived timestamps) on the simulated day so the Care
   * stage timeline places them correctly while fast-forwarding.
   */
  async getSimulatedNow(id: string): Promise<Date | null> {
    const result = await db
      .select({ simulatedNow: devPatientTimeOverrides.simulatedNow })
      .from(devPatientTimeOverrides)
      .where(eq(devPatientTimeOverrides.patientId, id))
      .limit(1);
    return result[0]?.simulatedNow ?? null;
  }

  /**
   * Find multiple patients by IDs (batch lookup to avoid N+1 queries)
   */
  async findByIds(ids: string[]): Promise<Map<string, Patient>> {
    if (ids.length === 0) return new Map();

    const uniqueIds = [...new Set(ids)];
    const result = await db.select().from(patients).where(inArray(patients.id, uniqueIds));

    const patientMap = new Map<string, Patient>();
    for (const patient of result) {
      patientMap.set(patient.id, patient);
    }
    return patientMap;
  }

  /** First patient of a tenant (individual orgs have exactly one). */
  async findByOrganizationId(organizationId: string): Promise<Patient | undefined> {
    const result = await db
      .select()
      .from(patients)
      .where(eq(patients.organizationId, organizationId))
      .limit(1);
    return result[0];
  }

  /**
   * Names of the patients in one organization (NULL = no organization) that
   * share a first name. Used to number test-patient copies ("… (run 3)") in
   * the dev start-over route; returns ids and names only.
   */
  async findNamesByOrganizationAndFirstName(
    organizationId: string | null,
    firstName: string
  ): Promise<Array<Pick<Patient, 'id' | 'firstName' | 'lastName'>>> {
    return db
      .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName })
      .from(patients)
      .where(
        and(
          organizationId ? eq(patients.organizationId, organizationId) : isNull(patients.organizationId),
          eq(patients.firstName, firstName)
        )
      );
  }

  /** Patients owned by a tenant (P1 B2C plan-cap checks; counts are tiny). */
  async countByOrganizationId(organizationId: string): Promise<number> {
    const rows = await db
      .select({ id: patients.id })
      .from(patients)
      .where(eq(patients.organizationId, organizationId));
    return rows.length;
  }

  /**
   * ED pilot program (R1-14): organizations with ED patients who are not opted
   * out: a keyed `ed_diagnosis`, or an active or paused ED preset protocol
   * (`ed_*`, wound care excluded). Ids only; for the startup ED roster warning.
   */
  async listOrganizationIdsWithEdPatients(): Promise<string[]> {
    const keyed = await db
      .selectDistinct({ organizationId: patients.organizationId })
      .from(patients)
      .where(and(isNotNull(patients.organizationId), isNull(patients.optOutAt), isNotNull(patients.edDiagnosis)));
    const onPreset = await db
      .selectDistinct({ organizationId: patients.organizationId })
      .from(patientProtocols)
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .where(
        and(
          isNotNull(patients.organizationId),
          isNull(patients.optOutAt),
          inArray(patientProtocols.status, ['active', 'paused']),
          sql`${protocolTemplates.presetKey} like 'ed\\_%'`,
          sql`${protocolTemplates.presetKey} <> 'ed_wound_care'`
        )
      );
    return [...new Set([...keyed, ...onPreset].map((r) => r.organizationId).filter((id): id is string => Boolean(id)))];
  }

  /**
   * Create a new patient
   */
  async create(data: NewPatient): Promise<Patient> {
    logger.info('Creating new patient', { language: data.language }); // never log the phone (PHI)
    const result = await db.insert(patients).values(data).returning();
    return result[0];
  }

  /**
   * Find or create patient by phone
   */
  async findOrCreate(phone: string, language: 'en' | 'es' = 'en'): Promise<Patient> {
    const existing = await this.findByPhone(phone);
    if (existing) {
      return existing;
    }

    return this.create({ phone, language, consentedAt: new Date() });
  }

  /**
   * Inbound SMS only: which patient a text from `phone` belongs to.
   *
   * `patients.phone` is not unique (a test cohort puts several synthetic
   * patients on one tester's phone, and "start over" copies reuse the phone),
   * and findByPhone has no ORDER BY, so a reply could land on an arbitrary row.
   * - Exactly one patient has the phone: that row, as findByPhone returns it
   *   (every real patient today), with no further query.
   * - Several: the one we most recently texted. Outbound texts are read from
   *   `messages` (Heather's replies, keyword replies, reminder texts) AND from
   *   completed SMS protocol touchpoints, because protocol texts such as the
   *   Day 1 text are not written to `messages`. None on record, or the lookup
   *   fails: the most recently created row.
   * - None: undefined; the caller creates the patient as today (findOrCreate).
   */
  async findBestByPhoneForInbound(phone: string): Promise<InboundPhoneMatch | undefined> {
    const candidates = await db
      .select()
      .from(patients)
      .where(eq(patients.phone, phone))
      .orderBy(desc(patients.createdAt))
      .limit(INBOUND_PHONE_CANDIDATE_LIMIT);
    if (candidates.length === 0) return undefined;
    if (candidates.length === 1) {
      return { patient: candidates[0], candidateCount: 1, candidateIds: [candidates[0].id], resolvedBy: 'only_match' };
    }

    const candidateIds = candidates.map((candidate) => candidate.id);
    let lastOutboundSms: Array<{ patientId: string; at: Date | string | null }> = [];
    try {
      const [fromMessages, fromTouchpoints] = await Promise.all([
        db
          .select({ patientId: messages.patientId, at: max(messages.createdAt) })
          .from(messages)
          .where(
            and(
              inArray(messages.patientId, candidateIds),
              eq(messages.direction, 'outbound'),
              eq(messages.channel, 'sms')
            )
          )
          .groupBy(messages.patientId),
        db
          .select({ patientId: patientProtocols.patientId, at: max(scheduledProtocolTouchpoints.executedAt) })
          .from(scheduledProtocolTouchpoints)
          .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
          .leftJoin(protocolTouchpoints, eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id))
          .where(
            and(
              inArray(patientProtocols.patientId, candidateIds),
              eq(scheduledProtocolTouchpoints.status, 'completed'),
              isNotNull(scheduledProtocolTouchpoints.executedAt),
              // The executor's own channel rule (getTouchpointDefinition):
              // the snapshot's channel, else the template's, else sms.
              sql`coalesce(${scheduledProtocolTouchpoints.definitionSnapshot}->>'channel', ${protocolTouchpoints.channel}::text, 'sms') = 'sms'`
            )
          )
          .groupBy(patientProtocols.patientId),
      ]);
      lastOutboundSms = [...fromMessages, ...fromTouchpoints];
    } catch (error) {
      logger.warn('Could not read outbound texts for a shared phone; using the newest patient row', {
        candidateCount: candidates.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const picked = pickInboundPatientForSharedPhone(candidates, lastOutboundSms);
    return { patient: picked.patient, candidateCount: candidates.length, candidateIds, resolvedBy: picked.resolvedBy };
  }

  /**
   * Get all patients
   */
  async findAll(options?: { limit?: number }): Promise<Patient[]> {
    if (options?.limit) {
      // Prioritize patients that have names set (seeded/real patients)
      return db
        .select()
        .from(patients)
        .where(isNotNull(patients.firstName))
        .orderBy(desc(patients.createdAt))
        .limit(options.limit);
    }
    return db.select().from(patients);
  }

  /**
   * Find likely patient matches for discharge-summary parsing.
   * This keeps OCR lookups narrow before the final scoring pass.
   */
  async findPotentialDischargeMatches(params: {
    mrn?: string;
    firstName?: string;
    lastName?: string;
    limit?: number;
    /**
     * Org isolation (enrollment scan, PLAN 3.13). undefined = unscoped, exactly
     * today's query. An array keeps matches inside those orgs: [] matches
     * nothing, and with no name and no MRN nothing is returned (never findAll).
     */
    organizationIds?: string[];
  }): Promise<Patient[]> {
    const scoped = Array.isArray(params.organizationIds);
    if (scoped && params.organizationIds!.length === 0) return [];

    const conditions = [];

    if (params.mrn?.trim()) {
      conditions.push(eq(patients.mrn, params.mrn.trim()));
    }

    if (params.firstName?.trim() && params.lastName?.trim()) {
      conditions.push(
        and(
          ilike(patients.firstName, `${params.firstName.trim()}%`),
          ilike(patients.lastName, `${params.lastName.trim()}%`)
        )
      );
    } else if (params.lastName?.trim()) {
      conditions.push(ilike(patients.lastName, `${params.lastName.trim()}%`));
    } else if (params.firstName?.trim()) {
      conditions.push(ilike(patients.firstName, `${params.firstName.trim()}%`));
    }

    if (conditions.length === 0) {
      if (scoped) return [];
      return this.findAll({ limit: params.limit ?? 50 });
    }

    return db
      .select()
      .from(patients)
      .where(
        scoped
          ? and(or(...conditions), inArray(patients.organizationId, params.organizationIds!))
          : or(...conditions)
      )
      .orderBy(desc(patients.updatedAt), desc(patients.createdAt))
      .limit(params.limit ?? 20);
  }

  /**
   * Pilot P1 (opt-out hardening): set or clear the opt-out timestamp.
   * `optOutAt` is the single source of truth for active/inactive — there is
   * deliberately no separate isActive column.
   */
  async setOptOut(id: string, optedOut: boolean, channel?: 'sms' | 'voice'): Promise<Patient> {
    logger.info(optedOut ? 'Marking patient opted-out' : 'Clearing patient opt-out', { id, channel });
    const result = await db
      .update(patients)
      .set({
        optOutAt: optedOut ? new Date() : null,
        optOutChannel: optedOut ? (channel ?? null) : null,
        updatedAt: new Date(),
      })
      .where(eq(patients.id, id))
      .returning();
    return result[0];
  }

  /**
   * Care-routing fields that decide WHICH clinical protocol a call runs:
   * `conditionRoute` (resolveVoiceProtocol: 'hf' cascade vs 'general' → ED
   * discharge under ED_DISCHARGE_PROTOCOL_ENABLED), the disease phase, and the
   * consent stamp. Used to bring an existing row to protocol parity (e.g. a
   * Clinical Studio test patient created before the route was set).
   */
  async updateCareRouting(
    id: string,
    updates: {
      conditionRoute?: 'hf' | 'general';
      diseasePhase?: Patient['diseasePhase'];
      consentedAt?: Date;
      /** Backfill only — set when a row predates the weight being parseable. */
      baselineWeightLbs?: string;
      baselineWeightAsOf?: Date;
      baselineWeightSource?: string;
    }
  ): Promise<Patient> {
    logger.info('Updating patient care routing', { id, updates });
    const result = await db
      .update(patients)
      .set({
        ...(updates.conditionRoute !== undefined ? { conditionRoute: updates.conditionRoute } : {}),
        ...(updates.diseasePhase !== undefined ? { diseasePhase: updates.diseasePhase } : {}),
        ...(updates.consentedAt !== undefined ? { consentedAt: updates.consentedAt } : {}),
        ...(updates.baselineWeightLbs !== undefined
          ? { baselineWeightLbs: updates.baselineWeightLbs }
          : {}),
        ...(updates.baselineWeightAsOf !== undefined
          ? { baselineWeightAsOf: updates.baselineWeightAsOf }
          : {}),
        ...(updates.baselineWeightSource !== undefined
          ? { baselineWeightSource: updates.baselineWeightSource }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(patients.id, id))
      .returning();
    return result[0];
  }

  /**
   * Update patient case context
   */
  async updateCaseContext(id: string, caseContext: string): Promise<Patient> {
    logger.info('Updating patient case context', { id });
    const result = await db
      .update(patients)
      .set({ caseContext })
      .where(eq(patients.id, id))
      .returning();
    return result[0];
  }

  /**
   * ED pilot (WS-D): compare-and-set on the whole caseContext string, for the
   * papers-first call plan (`caseContext.callPlan`, `caseContext.callPlanCondition`).
   * Writes `next` only when the stored caseContext is still exactly `expected`
   * (null = no caseContext), so a concurrent edit is never overwritten. Returns
   * false when someone else wrote first. Called ONLY from
   * apps/api/src/lib/call-plan/runner.ts (ONE_WRITER_RULES).
   */
  async writeCallPlanCas(id: string, expected: string | null, next: string): Promise<boolean> {
    const result = await db
      .update(patients)
      .set({ caseContext: next })
      .where(and(eq(patients.id, id), expected === null ? isNull(patients.caseContext) : eq(patients.caseContext, expected)))
      .returning({ id: patients.id });
    return result.length > 0;
  }

  /**
   * Restart patient journey: put the stage fields back to "just enrolled".
   * caseContext is passed in already cleared of interaction fields
   * (clearInteractionFieldsFromCaseContext). Trust level, profile, weights
   * and medications are never touched here.
   */
  async resetJourneyStage(id: string, input: { caseContext: string | null }): Promise<Patient | undefined> {
    logger.info('Resetting patient journey stage', { id });
    const now = new Date();
    const result = await db
      .update(patients)
      .set({
        caseContext: input.caseContext,
        careStage: 'unknown',
        careStageSince: null,
        onboardingStatus: 'not_started',
        status: null,
        lastStatusUpdate: now,
        updatedAt: now,
      })
      .where(eq(patients.id, id))
      .returning();
    return result[0];
  }

  /**
   * Update patient profile (firstName, lastName)
   */
  async updateProfile(id: string, profile: { firstName?: string; lastName?: string }): Promise<Patient> {
    logger.info('Updating patient profile', { id, profile });
    const result = await db
      .update(patients)
      .set({
        firstName: profile.firstName,
        lastName: profile.lastName,
        updatedAt: new Date(),
      })
      .where(eq(patients.id, id))
      .returning();
    return result[0];
  }

  /**
   * Update patient phone number with audit trail
   */
  async updatePhone(
    id: string,
    newPhone: string,
    changedBy: string,
    reason?: string
  ): Promise<{ patient: Patient; audit: any }> {
    logger.info('Updating patient phone', { id, newPhone, changedBy });

    // Get current patient data
    const patient = await this.findById(id);
    if (!patient) {
      throw new Error(`Patient not found: ${id}`);
    }

    const oldPhone = patient.phone;

    // Create audit trail entry
    const auditResult = await db
      .insert(phoneNumberChanges)
      .values({
        patientId: id,
        oldPhone,
        newPhone,
        changedBy,
        reason: reason || null,
        changedAt: new Date(),
      })
      .returning();

    // Update patient phone
    const patientResult = await db
      .update(patients)
      .set({
        phone: newPhone,
        updatedAt: new Date(),
      })
      .where(eq(patients.id, id))
      .returning();

    return {
      patient: patientResult[0],
      audit: auditResult[0],
    };
  }

  /**
   * Update patient fields (name, language, discharge date, case context, phone, etc.)
   */
  /**
   * Move a patient between organizations (doc 12: admin-only action; the
   * route layer audits it). null detaches the patient (legacy/unassigned).
   */
  async setOrganization(id: string, organizationId: string | null): Promise<Patient | undefined> {
    logger.info('Setting patient organization', { id, organizationId });
    const result = await db
      .update(patients)
      .set({ organizationId, updatedAt: new Date() })
      .where(eq(patients.id, id))
      .returning();
    return result[0];
  }

  async updatePatient(
    id: string,
    updates: {
      firstName?: string | null;
      lastName?: string | null;
      language?: 'en' | 'es';
      dischargeDate?: Date | null;
      caseContext?: string | null;
      phone?: string;
      email?: string | null;
      status?: string | null;
      coordinatorPhone?: string | null;
      /** Pilot payer-split fields; written by enrollment and by record_coverage_status. */
      payer?: string | null;
      payerConfirmedAt?: Date | null;
      payerConfirmedSource?: string | null;
      payerPlanLabel?: string | null;
    }
  ): Promise<Patient> {
    logger.info('Updating patient record', { id, updates });

    const updateData: any = {
      updatedAt: new Date(),
    };

    if (updates.firstName !== undefined) {
      updateData.firstName = updates.firstName || null;
    }
    if (updates.lastName !== undefined) {
      updateData.lastName = updates.lastName || null;
    }
    if (updates.language) {
      updateData.language = updates.language;
    }
    if (updates.dischargeDate !== undefined) {
      updateData.dischargeDate = updates.dischargeDate || null;
    }
    if (updates.caseContext !== undefined) {
      updateData.caseContext = updates.caseContext || null;
    }
    if (updates.phone !== undefined) {
      updateData.phone = updates.phone;
    }
    if (updates.email !== undefined) {
      updateData.email = updates.email || null;
    }
    if (updates.status !== undefined) {
      updateData.status = updates.status || null;
      updateData.lastStatusUpdate = new Date();
    }
    if (updates.coordinatorPhone !== undefined) {
      updateData.coordinatorPhone = updates.coordinatorPhone || null;
    }
    if (updates.payer !== undefined) {
      updateData.payer = updates.payer || null;
    }
    if (updates.payerConfirmedAt !== undefined) {
      updateData.payerConfirmedAt = updates.payerConfirmedAt || null;
    }
    if (updates.payerConfirmedSource !== undefined) {
      updateData.payerConfirmedSource = updates.payerConfirmedSource || null;
    }
    if (updates.payerPlanLabel !== undefined) {
      updateData.payerPlanLabel = updates.payerPlanLabel || null;
    }

    const result = await db
      .update(patients)
      .set(updateData)
      .where(eq(patients.id, id))
      .returning();

    return result[0];
  }

  /**
   * Promote the first recorded weight to the patient's baseline when none is on
   * file. Per protocol the day-0 self-reported weight IS the baseline; without
   * this, changeFromBaseline stays null forever and the assistant says "no weight
   * on file". The `isNull` guard makes this fill an EMPTY baseline only — it never
   * overwrites an existing (e.g. discharge) baseline, and is safe under concurrent
   * weight logs. Returns true when this call set the baseline.
   */
  async setBaselineWeightIfUnset(
    id: string,
    baselineWeightLbs: number,
    options?: { loggedAt?: Date }
  ): Promise<boolean> {
    // 4.1 / 0087: a promoted self-report is stamped with WHEN it was true and
    // WHERE it came from, so it can never masquerade as the discharge weight —
    // and a later summary upload knows it may overwrite it.
    const result = await db
      .update(patients)
      .set({
        baselineWeightLbs: baselineWeightLbs.toString(),
        baselineWeightAsOf: options?.loggedAt ?? new Date(),
        baselineWeightSource: 'first_self_report',
        updatedAt: new Date(),
      })
      .where(and(eq(patients.id, id), isNull(patients.baselineWeightLbs)))
      .returning({ id: patients.id });
    return result.length > 0;
  }

  /**
   * Delete a patient and all related records
   */
  async delete(id: string): Promise<void> {
    logger.info('Deleting patient and all related records', { id });

    const patient = await this.findById(id);
    if (!patient) {
      throw new Error(`Patient not found: ${id}`);
    }

    // Delete related records in dependency order (children first)
    // 1. Delete touchpoints for this patient's protocols
    const protocols = await db.select({ id: patientProtocols.id })
      .from(patientProtocols)
      .where(eq(patientProtocols.patientId, id));
    const protocolIds = protocols.map(p => p.id);

    if (protocolIds.length > 0) {
      await db.delete(scheduledProtocolTouchpoints)
        .where(inArray(scheduledProtocolTouchpoints.patientProtocolId, protocolIds));
      await db.delete(patientProtocols)
        .where(eq(patientProtocols.patientId, id));
    }

    // 1b. Newer FK children added after this list was written (previously caused
    // FK violations on delete, e.g. hf_patient_profiles). These go FIRST because
    // several of them also reference transcripts/checklists deleted below.
    // Findings before runs (findings FK the runs).
    await db.delete(conversationAuditFindings).where(eq(conversationAuditFindings.patientId, id));
    await db.delete(conversationAuditRuns).where(eq(conversationAuditRuns.patientId, id));
    await db.delete(conversationTriageDecisions).where(eq(conversationTriageDecisions.patientId, id));
    await db.delete(patientStatusSummaryRuns).where(eq(patientStatusSummaryRuns.patientId, id));
    await db.delete(callOutcomes).where(eq(callOutcomes.patientId, id));
    await db.delete(consentAuditLog).where(eq(consentAuditLog.patientId, id));
    await db.delete(hfPatientProfiles).where(eq(hfPatientProfiles.patientId, id));

    // 2. Delete all direct child records
    await db.delete(messages).where(eq(messages.patientId, id));
    await db.delete(transcripts).where(eq(transcripts.patientId, id));
    await db.delete(escalations).where(eq(escalations.patientId, id));
    await db.delete(escalationEvents).where(eq(escalationEvents.patientId, id));
    await db.delete(weightLogs).where(eq(weightLogs.patientId, id));
    await db.delete(patientMemoryEvents).where(eq(patientMemoryEvents.patientId, id));
    await db.delete(patientMemoryTopicState).where(eq(patientMemoryTopicState.patientId, id));
    await db.delete(patientConversationLoops).where(eq(patientConversationLoops.patientId, id));
    await db.delete(patientMemoryV2Runs).where(eq(patientMemoryV2Runs.patientId, id));
    await db.delete(devPatientTimeOverrides).where(eq(devPatientTimeOverrides.patientId, id));
    await db.delete(devPatientStateCheckpoints).where(eq(devPatientStateCheckpoints.patientId, id));
    await db.delete(medications).where(eq(medications.patientId, id));
    await db.delete(medicationChanges).where(eq(medicationChanges.patientId, id));
    await db.delete(pendingItems).where(eq(pendingItems.patientId, id));
    await db.delete(appointments).where(eq(appointments.patientId, id));
    await db.delete(scheduledAppointments).where(eq(scheduledAppointments.patientId, id));
    await db.delete(aiInteractions).where(eq(aiInteractions.patientId, id));
    await db.delete(phoneNumberChanges).where(eq(phoneNumberChanges.patientId, id));
    await db.delete(callRecords).where(eq(callRecords.patientId, id));
    await db.delete(streamingSessions).where(eq(streamingSessions.patientId, id));
    await db.delete(motivationProfiles).where(eq(motivationProfiles.patientId, id));
    await db.delete(patientCampaigns).where(eq(patientCampaigns.patientId, id));
    await db.delete(interactionChecklists).where(eq(interactionChecklists.patientId, id));

    // 3. Delete the patient record itself
    await db.delete(patients).where(eq(patients.id, id));

    logger.info('Patient and all related records deleted', { id });
  }
}

export const patientRepository = new PatientRepository();
