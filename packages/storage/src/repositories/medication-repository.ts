/**
 * Medication Repository
 * Database operations for Medication table
 */

import { eq, and, desc, inArray, isNull, or, isNotNull, type SQL } from 'drizzle-orm';
import {
  db, medications, medicationChanges, missedDoseEvents,
  type Medication, type NewMedication, type NewMedicationChange,
  type MissedDoseEvent, type NewMissedDoseEvent,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('medication-repository');

/** Collapse "Aspirin 81 mg" and "Aspirin" to the same dedupe bucket. */
export function medicationNameDedupeKey(medicationName: string): string {
  const normalized = medicationName.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return '';
  return normalized.split(/\s+/)[0] ?? normalized;
}

/**
 * Query conditions for a patient's medications. When `activeOnly` is true the
 * filter excludes soft-deleted rows (`is_active = false`) — this is the single
 * place the "active meds for call context" scoping lives, so discontinued
 * medications never reach session-context assembly.
 */
/**
 * Which duplicate rows may be deleted (pure — exported for tests). Per drug
 * key, keep the row that carries the discharge data (directive > dosage >
 * newest); directive-bearing rows are NEVER deleted, even as duplicates.
 */
export function selectMedicationDedupeDeletions(
  rows: Array<Pick<Medication, 'id' | 'medicationName' | 'dischargeDirective' | 'dosage' | 'createdAt'>>
): string[] {
  const byKey = new Map<string, typeof rows>();
  for (const med of rows) {
    const key = medicationNameDedupeKey(med.medicationName);
    if (!key) continue;
    const group = byKey.get(key) ?? [];
    group.push(med);
    byKey.set(key, group);
  }

  const rank = (med: (typeof rows)[number]): number =>
    (med.dischargeDirective?.trim() ? 2 : 0) + (med.dosage?.trim() ? 1 : 0);
  const deleteIds: string[] = [];
  for (const group of byKey.values()) {
    if (group.length <= 1) continue;
    const best = [...group].sort(
      (a, b) => rank(b) - rank(a) || b.createdAt.getTime() - a.createdAt.getTime()
    )[0];
    for (const med of group) {
      if (med.id === best.id) continue;
      // A directive-bearing row is discharge data; never delete it.
      if (med.dischargeDirective?.trim()) continue;
      deleteIds.push(med.id);
    }
  }
  return deleteIds;
}

export function medicationScopeConditions(patientId: string, activeOnly: boolean): SQL[] {
  const conditions: SQL[] = [eq(medications.patientId, patientId)];
  if (activeOnly) {
    conditions.push(eq(medications.isActive, true));
  }
  return conditions;
}

export class MedicationRepository {
  /**
   * Create a new medication record
   */
  async create(data: NewMedication): Promise<Medication> {
    logger.info('Creating medication', { 
      patientId: data.patientId, 
      medicationName: data.medicationName 
    });
    const result = await db.insert(medications).values(data).returning();
    return result[0];
  }

  /**
   * Remove duplicate medication rows for a patient.
   *
   * 3.3 (2026-08-20): keep the row that carries the discharge data — prefer
   * dischargeDirective > dosage > newest — and NEVER delete a directive-bearing
   * row. The old newest-wins rule kept a junk row created by the voice
   * adherence tool and hard-deleted the discharge row with directive='start',
   * which is how the med walk lost its content between Nadine's calls.
   */
  async dedupeByNameForPatient(patientId: string): Promise<number> {
    const all = await this.findByPatientId(patientId, false);
    const deleteIds = selectMedicationDedupeDeletions(all);

    if (deleteIds.length === 0) return 0;

    // Never hard-delete rows that have audit history — medication_changes rows
    // reference medications.id (no cascade), so deleting a referenced row
    // would violate the FK and 500 the meds endpoint.
    const referenced = await db
      .select({ medicationId: medicationChanges.medicationId })
      .from(medicationChanges)
      .where(inArray(medicationChanges.medicationId, deleteIds));
    const referencedIds = new Set(referenced.map((r) => r.medicationId));
    const safeIds = deleteIds.filter((id) => !referencedIds.has(id));

    if (safeIds.length > 0) {
      await db.delete(medications).where(inArray(medications.id, safeIds));
      logger.info('Deduped patient medications', { patientId, removed: safeIds.length });
    }

    return safeIds.length;
  }

  /**
   * Get all medications for a patient
   */
  async findByPatientId(patientId: string, activeOnly: boolean = false): Promise<Medication[]> {
    return db
      .select()
      .from(medications)
      .where(and(...medicationScopeConditions(patientId, activeOnly)));
  }

  /**
   * Medications with an OPEN refill request / access barrier (Block 10):
   * a reported barrier or refill need that Heather has not yet verified as
   * resolved. These drive the next-call verification item on the agenda.
   */
  async findWithOpenAccessBarrier(patientId: string): Promise<Medication[]> {
    return db
      .select()
      .from(medications)
      .where(
        and(
          eq(medications.patientId, patientId),
          isNull(medications.accessBarrierResolvedAt),
          or(isNotNull(medications.accessBarrierReportedAt), isNotNull(medications.refillRequestedAt))
        )
      );
  }

  /**
   * Find a specific medication by ID
   */
  async findById(id: string): Promise<Medication | undefined> {
    const result = await db
      .select()
      .from(medications)
      .where(eq(medications.id, id))
      .limit(1);

    return result[0];
  }

  /**
   * Find medication by name for a patient
   */
  async findByNameAndPatient(
    patientId: string,
    medicationName: string
  ): Promise<Medication | undefined> {
    const result = await db
      .select()
      .from(medications)
      .where(
        and(
          eq(medications.patientId, patientId),
          eq(medications.medicationName, medicationName)
        )
      )
      .limit(1);

    return result[0];
  }

  /**
   * Update a medication record
   */
  async update(id: string, data: Partial<NewMedication>): Promise<Medication> {
    logger.info('Updating medication', { id });
    const result = await db
      .update(medications)
      .set(data)
      .where(eq(medications.id, id))
      .returning();

    return result[0];
  }

  /**
   * Update a medication and append its audit rows atomically.
   * Used by the dashboard edit/discontinue endpoints — every field change
   * lands a medication_changes row in the same transaction as the update.
   */
  async updateWithAudit(
    id: string,
    data: Partial<NewMedication>,
    changes: NewMedicationChange[]
  ): Promise<Medication> {
    logger.info('Updating medication with audit', { id, auditRows: changes.length });
    return db.transaction(async (tx) => {
      const result = await tx
        .update(medications)
        .set(data)
        .where(eq(medications.id, id))
        .returning();
      if (changes.length > 0) {
        await tx.insert(medicationChanges).values(changes);
      }
      return result[0];
    });
  }

  /**
   * Log medication adherence (taken or missed)
   */
  async logAdherence(
    id: string,
    taken: boolean,
    timestamp: Date = new Date()
  ): Promise<Medication> {
    const medication = await this.findById(id);
    
    if (!medication) {
      throw new Error(`Medication not found: ${id}`);
    }

    const updates: Partial<NewMedication> = {};

    if (taken) {
      updates.lastTakenAt = timestamp;
    } else {
      updates.missedDosesCount = (medication.missedDosesCount || 0) + 1;
    }

    // Recalculate adherence rate (simple implementation)
    // In production, would track all adherence events
    const totalDoses = (medication.missedDosesCount || 0) + 100; // Assume 100 taken doses
    const takenDoses = 100;
    updates.adherenceRate = ((takenDoses / totalDoses) * 100).toFixed(2) as any;

    return this.update(id, updates);
  }

  /**
   * Increment missed doses count
   */
  async incrementMissedDoses(id: string): Promise<Medication> {
    const medication = await this.findById(id);
    
    if (!medication) {
      throw new Error(`Medication not found: ${id}`);
    }

    return this.update(id, {
      missedDosesCount: (medication.missedDosesCount || 0) + 1,
    });
  }

  /**
   * Mark medication as inactive
   */
  async deactivate(id: string): Promise<Medication> {
    return this.update(id, { isActive: false });
  }

  /**
   * Record what the discharge document said to do with this drug (0073).
   *
   * Directive-only: deliberately touches nothing else, so reconciliation can
   * mark a long-standing medication 'continue' without overwriting a name or
   * dose a care manager corrected by hand.
   */
  async setDischargeDirective(
    id: string,
    dischargeDirective: 'start' | 'continue' | 'change' | 'stop'
  ): Promise<Medication> {
    return this.update(id, { dischargeDirective });
  }

  /**
   * Mark medication as active
   */
  async activate(id: string): Promise<Medication> {
    return this.update(id, { isActive: true });
  }

  /**
   * Delete a medication record
   */
  async delete(id: string): Promise<void> {
    await db.delete(medications).where(eq(medications.id, id));
  }

  /**
   * Calculate overall adherence rate for a patient
   */
  async calculatePatientAdherenceRate(patientId: string): Promise<number> {
    const patientMeds = await this.findByPatientId(patientId, true);
    
    if (patientMeds.length === 0) {
      return 100; // No medications = 100% adherence
    }

    const totalAdherence = patientMeds.reduce((sum, med) => {
      return sum + (parseFloat(med.adherenceRate as any) || 0);
    }, 0);

    return totalAdherence / patientMeds.length;
  }
}

/**
 * Missed-dose events (0095, CTP #3 Block 2.3).
 *
 * Separate from the adherence counter on `medications`: this is the per-event
 * history Kay's "3 of the last 4 calls" pattern needs, and the only place a
 * reason and its date are kept.
 */
export class MissedDoseEventRepository {
  async record(event: NewMissedDoseEvent): Promise<MissedDoseEvent> {
    const [row] = await db.insert(missedDoseEvents).values(event).returning();
    return row;
  }

  /** Newest first. `limit` bounds the pattern window (4 for the forgot rule). */
  async listRecentForPatient(patientId: string, limit = 10): Promise<MissedDoseEvent[]> {
    return db
      .select()
      .from(missedDoseEvents)
      .where(eq(missedDoseEvents.patientId, patientId))
      .orderBy(desc(missedDoseEvents.reportedAt))
      .limit(limit);
  }
}

export const missedDoseEventRepository = new MissedDoseEventRepository();

export const medicationRepository = new MedicationRepository();

