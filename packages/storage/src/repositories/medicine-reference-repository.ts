/**
 * Medicine Reference Repository (0074 / FEATURE_MEDICINE_REFERENCE).
 *
 * A shared, per-drug cache of US FDA (openFDA) label data, keyed by normalized
 * active ingredient. The gather populates it at enrollment; Heather's lookup
 * reads it at call time. Never a live openFDA call on either the write or read
 * path here — the fetch lives in apps/api/src/lib/medicine-reference.ts.
 */
import { eq, inArray } from 'drizzle-orm';
import {
  db,
  medicineReference,
  type MedicineReference,
  type NewMedicineReference,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('medicine-reference-repository');

export class MedicineReferenceRepository {
  /** One drug by its normalized active-ingredient key ("carvedilol"). */
  async findByNormalizedName(normalizedName: string): Promise<MedicineReference | undefined> {
    const rows = await db
      .select()
      .from(medicineReference)
      .where(eq(medicineReference.normalizedName, normalizedName))
      .limit(1);
    return rows[0];
  }

  /** Batch lookup for a call's medication set — one indexed read. */
  async findByNormalizedNames(normalizedNames: string[]): Promise<MedicineReference[]> {
    if (normalizedNames.length === 0) return [];
    return db
      .select()
      .from(medicineReference)
      .where(inArray(medicineReference.normalizedName, normalizedNames));
  }

  /**
   * Upsert a drug's cached label. First-writer creates it; a later gather for
   * the same drug refreshes it (idempotent on the normalized_name unique index),
   * so re-fetching a drug never duplicates a row.
   */
  async upsert(entry: NewMedicineReference): Promise<MedicineReference | undefined> {
    try {
      const rows = await db
        .insert(medicineReference)
        .values(entry)
        .onConflictDoUpdate({
          target: medicineReference.normalizedName,
          set: {
            displayName: entry.displayName,
            source: entry.source ?? 'openfda',
            fdaGenericName: entry.fdaGenericName,
            fdaBrandName: entry.fdaBrandName,
            purpose: entry.purpose,
            howItWorks: entry.howItWorks,
            commonSideEffects: entry.commonSideEffects,
            safetyPregnancy: entry.safetyPregnancy,
            safetyNursing: entry.safetyNursing,
            safetyPopulations: entry.safetyPopulations,
            appearance: entry.appearance,
            raw: entry.raw,
            fetchStatus: entry.fetchStatus ?? 'ok',
            fetchedAt: new Date(),
            updatedAt: new Date(),
          },
        })
        .returning();
      return rows[0];
    } catch (error) {
      logger.error('Failed to upsert medicine reference', error, {
        normalizedName: entry.normalizedName,
      });
      return undefined;
    }
  }
}

export const medicineReferenceRepository = new MedicineReferenceRepository();
