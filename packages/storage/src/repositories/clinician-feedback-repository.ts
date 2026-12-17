/**
 * Clinician input layer (migration 0068) — repository.
 *
 * CRUD over the three tables of the product intelligence pipeline:
 * clinician_feedback (raw input), feedback_triage_runs (background reasoning
 * passes), product_dev_items (the proposed backlog developers approve).
 *
 * Feedback deliberately survives Test Lab resets: the step/transcript FKs are
 * SET NULL and the quotes/step identity are denormalized on the feedback row,
 * so nothing here should ever cascade a delete into this table.
 */
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  clinicianFeedback,
  db,
  patients,
  feedbackTriageRuns,
  productDevItems,
  type ClinicianFeedback,
  type FeedbackTriageRun,
  type NewClinicianFeedback,
  type NewFeedbackTriageRun,
  type NewProductDevItem,
  type ProductDevItem,
} from '../db';

/** Statuses that make an item part of the "open backlog" the triage agent sees. */
export const OPEN_ITEM_STATUSES = ['proposed', 'approved', 'in_progress'] as const;

export class ClinicianFeedbackRepository {
  // ---- clinician_feedback ----

  async createFeedback(input: NewClinicianFeedback): Promise<ClinicianFeedback> {
    const [row] = await db.insert(clinicianFeedback).values(input).returning();
    return row;
  }

  async findFeedbackById(id: string): Promise<ClinicianFeedback | undefined> {
    const [row] = await db
      .select()
      .from(clinicianFeedback)
      .where(eq(clinicianFeedback.id, id))
      .limit(1);
    return row;
  }

  async updateFeedbackStatus(id: string, status: string): Promise<void> {
    await db
      .update(clinicianFeedback)
      .set({ status, updatedAt: new Date() })
      .where(eq(clinicianFeedback.id, id));
  }

  async listFeedbackForPatient(patientId: string, limit = 50): Promise<ClinicianFeedback[]> {
    return db
      .select()
      .from(clinicianFeedback)
      .where(eq(clinicianFeedback.patientId, patientId))
      .orderBy(desc(clinicianFeedback.createdAt))
      .limit(limit);
  }

  /**
   * Cross-patient feedback list, filterable by protocol lane and diagnosis
   * (ED pilot, Wave 3.3).
   *
   * This surface doubles as the study's provider adoption/acceptability
   * instrument for Aim 2: "submissions per provider, per ED call" is only
   * answerable if feedback can be counted ACROSS patients and narrowed to the
   * ED lane. Per-patient listing alone cannot answer it.
   *
   * Lane is derived by joining to the patient rather than denormalized onto the
   * feedback row: conditionRoute/edDiagnosis are the authoritative values and a
   * copy taken at submission time would drift if a patient were re-routed.
   */
  async listFeedback(options: {
    conditionRoute?: 'hf' | 'general';
    edDiagnosis?: string;
    submittedByUserId?: string;
    limit?: number;
  } = {}): Promise<
    Array<ClinicianFeedback & { conditionRoute: string | null; edDiagnosis: string | null }>
  > {
    const conditions: SQL[] = [];
    if (options.conditionRoute) {
      conditions.push(eq(patients.conditionRoute, options.conditionRoute));
    }
    if (options.edDiagnosis) {
      conditions.push(eq(patients.edDiagnosis, options.edDiagnosis));
    }
    if (options.submittedByUserId) {
      conditions.push(eq(clinicianFeedback.submittedByUserId, options.submittedByUserId));
    }

    const rows = await db
      .select({
        feedback: clinicianFeedback,
        conditionRoute: patients.conditionRoute,
        edDiagnosis: patients.edDiagnosis,
      })
      .from(clinicianFeedback)
      // LEFT join so Test Lab feedback never attached to a patient still shows
      // up in the UNFILTERED list. When a lane filter is applied the WHERE on a
      // patient column excludes those null-patient rows anyway, which is right:
      // feedback with no patient cannot belong to a lane.
      .leftJoin(patients, eq(patients.id, clinicianFeedback.patientId))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(clinicianFeedback.createdAt))
      .limit(options.limit ?? 200);

    return rows.map((row) => ({
      ...row.feedback,
      conditionRoute: row.conditionRoute ?? null,
      edDiagnosis: row.edDiagnosis ?? null,
    }));
  }

  // ---- feedback_triage_runs ----

  async createTriageRun(input: NewFeedbackTriageRun): Promise<FeedbackTriageRun> {
    const [row] = await db.insert(feedbackTriageRuns).values(input).returning();
    return row;
  }

  async updateTriageRun(
    id: string,
    changes: Partial<Pick<FeedbackTriageRun, 'status' | 'model' | 'rawOutput' | 'error' | 'startedAt' | 'completedAt'>>
  ): Promise<void> {
    await db.update(feedbackTriageRuns).set(changes).where(eq(feedbackTriageRuns.id, id));
  }

  async latestTriageRunForFeedback(feedbackId: string): Promise<FeedbackTriageRun | undefined> {
    const [row] = await db
      .select()
      .from(feedbackTriageRuns)
      .where(eq(feedbackTriageRuns.feedbackId, feedbackId))
      .orderBy(desc(feedbackTriageRuns.createdAt))
      .limit(1);
    return row;
  }

  // ---- product_dev_items ----

  async insertItems(items: NewProductDevItem[]): Promise<ProductDevItem[]> {
    if (items.length === 0) return [];
    return db.insert(productDevItems).values(items).returning();
  }

  async findItemById(id: string): Promise<ProductDevItem | undefined> {
    const [row] = await db
      .select()
      .from(productDevItems)
      .where(eq(productDevItems.id, id))
      .limit(1);
    return row;
  }

  async listItemsByTriageRunId(triageRunId: string): Promise<ProductDevItem[]> {
    return db
      .select()
      .from(productDevItems)
      .where(eq(productDevItems.triageRunId, triageRunId))
      .orderBy(sql`${productDevItems.priorityRank} ASC NULLS LAST`, desc(productDevItems.createdAt));
  }

  async findItemsByIds(ids: string[]): Promise<ProductDevItem[]> {
    if (ids.length === 0) return [];
    return db.select().from(productDevItems).where(inArray(productDevItems.id, ids));
  }

  async listItems(
    filter: { status?: string; kind?: string; severity?: string } = {},
    limit = 200
  ): Promise<ProductDevItem[]> {
    const conditions: SQL[] = [];
    if (filter.status) conditions.push(eq(productDevItems.status, filter.status));
    if (filter.kind) conditions.push(eq(productDevItems.kind, filter.kind));
    if (filter.severity) conditions.push(eq(productDevItems.severity, filter.severity));
    return db
      .select()
      .from(productDevItems)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(
        // NULL ranks sink to the bottom; ties break newest-first.
        sql`${productDevItems.priorityRank} ASC NULLS LAST`,
        desc(productDevItems.createdAt)
      )
      .limit(limit);
  }

  /** The open backlog the triage agent sees for duplicate/conflict detection. */
  async listOpenItems(limit = 200): Promise<ProductDevItem[]> {
    return db
      .select()
      .from(productDevItems)
      .where(inArray(productDevItems.status, [...OPEN_ITEM_STATUSES]))
      .orderBy(sql`${productDevItems.priorityRank} ASC NULLS LAST`, desc(productDevItems.createdAt))
      .limit(limit);
  }

  async updateItem(
    id: string,
    changes: Partial<
      Pick<
        ProductDevItem,
        | 'status'
        | 'reviewNote'
        | 'plan'
        | 'severity'
        | 'kind'
        | 'title'
        | 'summary'
        | 'affectedWorkflow'
        | 'priorityRank'
        | 'duplicateOfItemId'
        | 'reviewedByUserId'
        | 'reviewedAt'
        | 'exportedAt'
      >
    >
  ): Promise<ProductDevItem | undefined> {
    const [row] = await db
      .update(productDevItems)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(productDevItems.id, id))
      .returning();
    return row;
  }

  /** Stamp exported_at + status for items the tasks-file export has consumed. */
  async markItemsExported(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await db
      .update(productDevItems)
      .set({ status: 'exported', exportedAt: new Date(), updatedAt: new Date() })
      .where(inArray(productDevItems.id, ids));
  }
}

export const clinicianFeedbackRepository = new ClinicianFeedbackRepository();
