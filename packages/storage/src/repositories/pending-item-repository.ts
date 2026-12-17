/**
 * Pending Item Repository
 * Database operations for PendingItem table
 */

import { eq, and, lte, lt, gte, desc, inArray, sql } from 'drizzle-orm';
import { db, pendingItems, patients, type PendingItem, type NewPendingItem, type Patient } from '../db';
import { createLogger } from '../../../common/src/logger';
import { keepPromiseOnClose } from '../lib/heather-promise-close';

export interface PendingItemWithPatient extends Omit<PendingItem, 'description'> {
  patient?: Patient | null;
  title: string;
  description: string;
  type: string;
}

const logger = createLogger('pending-item-repository');

export class PendingItemRepository {
  /**
   * Create a new pending item
   */
  async create(data: NewPendingItem): Promise<PendingItem> {
    logger.info('Creating pending item', { 
      patientId: data.patientId, 
      itemType: data.itemType 
    });
    const result = await db.insert(pendingItems).values(data).returning();
    return result[0];
  }

  /**
   * Get all pending items for a patient
   */
  async findByPatientId(patientId: string): Promise<PendingItem[]> {
    return db
      .select()
      .from(pendingItems)
      .where(eq(pendingItems.patientId, patientId));
  }

  /**
   * Get pending items by status
   */
  async findByPatientIdAndStatus(
    patientId: string,
    status: 'pending' | 'completed' | 'overdue'
  ): Promise<PendingItem[]> {
    return db
      .select()
      .from(pendingItems)
      .where(
        and(
          eq(pendingItems.patientId, patientId),
          eq(pendingItems.status, status)
        )
      );
  }

  /**
   * Get pending items by type
   */
  async findByPatientIdAndType(
    patientId: string,
    itemType: 'lab' | 'appointment' | 'medication_refill' | 'follow_up_call'
  ): Promise<PendingItem[]> {
    return db
      .select()
      .from(pendingItems)
      .where(
        and(
          eq(pendingItems.patientId, patientId),
          eq(pendingItems.itemType, itemType)
        )
      );
  }

  /**
   * Find all pending items by type (for all patients)
   */
  async findAllPendingByType(
    itemType: 'lab' | 'appointment' | 'medication_refill' | 'follow_up_call'
  ): Promise<PendingItem[]> {
    return db
      .select()
      .from(pendingItems)
      .where(
        and(
          eq(pendingItems.status, 'pending'),
          eq(pendingItems.itemType, itemType)
        )
      );
  }

  /**
   * Find a specific pending item by ID
   */
  async findById(id: string): Promise<PendingItem | undefined> {
    const result = await db
      .select()
      .from(pendingItems)
      .where(eq(pendingItems.id, id))
      .limit(1);

    return result[0];
  }

  /**
   * Update a pending item
   */
  async update(id: string, data: Partial<NewPendingItem>): Promise<PendingItem> {
    logger.info('Updating pending item', { id });
    const result = await db
      .update(pendingItems)
      .set(data)
      .where(eq(pendingItems.id, id))
      .returning();

    return result[0];
  }

  /**
   * Mark item as completed
   */
  async markCompleted(id: string, closedBy?: string): Promise<PendingItem> {
    const completed = await this.update(id, {
      status: 'completed',
      completedAt: new Date(),
      ...(closedBy ? { closedBy } : {}),
    });
    // ED transitions (ADD-A2 §3): closing the item keeps the promise Heather
    // made when she handed it off. This is THE close path — there is no
    // second one — and it is exactly-once at the SQL level
    // (`WHERE promise_kept_at IS NULL`). Flag-gated, best-effort, awaited so
    // the stamp lands before the caller reads the ledger, and swallowed so a
    // bookkeeping failure can never fail a close.
    await keepPromiseOnClose('pending_item', id);
    return completed;
  }

  /* ---------------------------------------------------------------------
   * Resolution tracking (migration 0078)
   * ------------------------------------------------------------------ */

  /**
   * Stamp independent verification that a closed loop actually closed
   * (callback confirmed it, record re-read showed it, or the care team
   * confirmed). Idempotent: an already-verified item keeps its first stamp.
   */
  async markVerified(
    id: string,
    method: 'callback' | 'record_reread' | 'care_team_confirm',
    at: Date = new Date()
  ): Promise<PendingItem | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    if (existing.verifiedAt) return existing;
    return this.update(id, { verifiedAt: at, verificationMethod: method });
  }

  /** Append one entry to the resolution attempt log (jsonb array). */
  async appendResolutionAttempt(
    id: string,
    attempt: { at: string; actor: string; action: string; outcome: string; note?: string | null }
  ): Promise<PendingItem | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    const log = Array.isArray(existing.resolutionAttempts)
      ? (existing.resolutionAttempts as unknown[])
      : [];
    return this.update(id, { resolutionAttempts: [...log, attempt] });
  }

  /** Items linked to an escalation (verification exceptions / loops raised for it). */
  async findByEscalationId(escalationId: string): Promise<PendingItem[]> {
    return db
      .select()
      .from(pendingItems)
      .where(eq(pendingItems.escalationId, escalationId))
      .orderBy(desc(pendingItems.createdAt));
  }

  /**
   * Metric feed: items CLOSED (status completed) in [start, end), optionally
   * restricted to patients in the given organizations (undefined = unscoped,
   * [] = none). Full rows; the metric module does the counting.
   */
  async closedItemsInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<PendingItem[]> {
    const conditions = [
      eq(pendingItems.status, 'completed'),
      gte(pendingItems.completedAt, params.start),
      lt(pendingItems.completedAt, params.end),
    ];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            pendingItems.patientId,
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
      .from(pendingItems)
      .where(and(...conditions))
      .orderBy(pendingItems.completedAt);
  }

  /**
   * Resolution-ledger feed: every item identified in [start, end), including
   * unresolved rows, optionally restricted to patients in the given orgs.
   */
  async findCreatedInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<PendingItem[]> {
    const conditions = [
      gte(pendingItems.createdAt, params.start),
      lt(pendingItems.createdAt, params.end),
    ];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            pendingItems.patientId,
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
      .from(pendingItems)
      .where(and(...conditions))
      .orderBy(pendingItems.createdAt);
  }

  /** Open (pending/overdue) items, optionally org-scoped, for the population lens. */
  async openItems(params?: { organizationIds?: string[] }): Promise<PendingItem[]> {
    const conditions = [inArray(pendingItems.status, ['pending', 'overdue'])];
    if (params?.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            pendingItems.patientId,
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
      .from(pendingItems)
      .where(and(...conditions))
      .orderBy(desc(pendingItems.createdAt));
  }

  /**
   * Mark item as overdue
   */
  async markOverdue(id: string): Promise<PendingItem> {
    return this.update(id, { status: 'overdue' });
  }

  /**
   * Get overdue items for a patient
   */
  async findOverdueItems(patientId: string): Promise<PendingItem[]> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayString = today.toISOString().split('T')[0]; // Format as YYYY-MM-DD

    return db
      .select()
      .from(pendingItems)
      .where(
        and(
          eq(pendingItems.patientId, patientId),
          eq(pendingItems.status, 'pending'),
          lte(pendingItems.dueDate, todayString)
        )
      );
  }

  /**
   * Update overdue statuses for a patient
   */
  async updateOverdueStatuses(patientId: string): Promise<number> {
    const overdueItems = await this.findOverdueItems(patientId);
    
    for (const item of overdueItems) {
      await this.markOverdue(item.id);
    }

    return overdueItems.length;
  }

  /**
   * Find pending items linked to an interaction checklist
   */
  async findByInteractionChecklistId(checklistId: string): Promise<PendingItem[]> {
    return db
      .select()
      .from(pendingItems)
      .where(eq(pendingItems.interactionChecklistId, checklistId))
      .orderBy(desc(pendingItems.createdAt));
  }

  /**
   * Delete a pending item
   */
  async delete(id: string): Promise<void> {
    await db.delete(pendingItems).where(eq(pendingItems.id, id));
  }

  /**
   * Get counts by status for a patient
   */
  async getStatusCounts(patientId: string): Promise<{
    pending: number;
    completed: number;
    overdue: number;
  }> {
    const items = await this.findByPatientId(patientId);

    return {
      pending: items.filter((i) => i.status === 'pending').length,
      completed: items.filter((i) => i.status === 'completed').length,
      overdue: items.filter((i) => i.status === 'overdue').length,
    };
  }

  /**
   * Find all pending items with patient data attached
   */
  async findPendingWithPatients(): Promise<PendingItemWithPatient[]> {
    const items = await db
      .select({
        pendingItem: pendingItems,
        patient: patients,
      })
      .from(pendingItems)
      .leftJoin(patients, eq(pendingItems.patientId, patients.id))
      .where(eq(pendingItems.status, 'pending'))
      .orderBy(desc(pendingItems.dueDate));

    return items.map(({ pendingItem, patient }) => ({
      ...pendingItem,
      patient,
      title: pendingItem.itemType.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      description: pendingItem.description || '',
      type: pendingItem.itemType,
    }));
  }
}

export const pendingItemRepository = new PendingItemRepository();
