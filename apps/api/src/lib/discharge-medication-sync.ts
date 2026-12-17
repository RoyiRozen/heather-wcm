/**
 * Applies the discharge-medication reconciliation plan to a patient's rows.
 *
 * Split from `discharge-medication-reconciliation.ts` so the planning logic stays
 * free of storage imports and its unit tests do not need a database.
 *
 * Wired into patient creation and case-context updates. Without it, discharge
 * medications live only in `patients.case_context` while the Medications tab and
 * every call-context path read the `medications` table — so a freshly enrolled
 * patient shows "No active medications on file" and Heather never asks about
 * their diuretic, even though the enrolment report lists it.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import {
  buildReconciliationPlan,
  medicationKey,
  parseDischargeMedication,
} from './discharge-medication-reconciliation';
import { medicationResolutionKey } from '../../../../packages/models/src/clinical-knowledge';

const logger = createLogger('discharge-medication-sync');

export interface DischargeMedicationSyncResult {
  inserted: number;
  discontinued: number;
  unparseable: string[];
  /** Existing rows whose discharge directive was recorded (0073). */
  directivesUpdated?: number;
}

const EMPTY: DischargeMedicationSyncResult = {
  inserted: 0,
  discontinued: 0,
  unparseable: [],
  directivesUpdated: 0,
};

/** Column widths in `medications` — writing past them throws 22001. */
const MAX_NAME_CHARS = 100;
const MAX_DOSAGE_CHARS = 50;
const MAX_FREQUENCY_CHARS = 50;

/**
 * Trim a value to what the column will hold, cutting on a word boundary.
 *
 * A discharge sig is routinely longer than the 50 characters `frequency`
 * allows — "tablet — take 1 tablet by mouth twice daily for 30 days" is 55 —
 * and Postgres rejects the row rather than truncating it. That rejection used
 * to abort the whole reconciliation: a patient enrolled on five drugs got the
 * one whose directions happened to fit, and the other four never appeared.
 */
function clamp(value: string | undefined | null, max: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed || null;
  const slice = trimmed.slice(0, max);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? slice.slice(0, lastSpace) : slice).trim();
}

/**
 * Pull the discharge medication strings out of a stored caseContext blob.
 *
 * Reads the categorized buckets as well as the flat list (0073). The parser
 * separates NEW from CONTINUING from CHANGED, and that distinction is the whole
 * point of MED-21 — a drug the patient has taken for years must not be
 * introduced as new. The directive rides along as a trailing marker, which
 * `parseDischargeMedication` already knows how to read and strip.
 *
 * A drug appearing in several buckets is kept once, with the most specific
 * directive winning (stop > change > continue > start > unmarked).
 */
export function dischargeMedicationsFromCaseContext(
  caseContext: string | null | undefined
): string[] {
  if (!caseContext) return [];
  try {
    const parsed = JSON.parse(caseContext) as {
      medications?: unknown;
      medicationsToStart?: unknown;
      medicationsToContinue?: unknown;
      medicationsToChange?: unknown;
      medicationsToStop?: unknown;
    };

    const asStrings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter(
            (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
          )
        : [];

    // Least specific first: later buckets overwrite the directive for the same drug.
    const buckets: Array<{ entries: string[]; marker: string }> = [
      { entries: asStrings(parsed.medications), marker: '' },
      { entries: asStrings(parsed.medicationsToStart), marker: ' — START' },
      { entries: asStrings(parsed.medicationsToContinue), marker: ' — CONTINUE' },
      { entries: asStrings(parsed.medicationsToChange), marker: ' — CHANGED' },
      { entries: asStrings(parsed.medicationsToStop), marker: ' — STOP' },
    ];

    const byDrug = new Map<string, string>();
    for (const { entries, marker } of buckets) {
      for (const entry of entries) {
        const text = entry.trim();
        const parsedMed = parseDischargeMedication(text);
        // Unparseable lines are kept verbatim so the reconciler still reports
        // them as unparseable rather than silently dropping them here.
        const key = parsedMed ? medicationKey(parsedMed.medicationName) : text.toLowerCase();
        // Don't double-mark a line that already carries its own directive.
        byDrug.set(key, parsedMed?.direction ? text : `${text}${marker}`);
      }
    }

    return [...byDrug.values()];
  } catch {
    return [];
  }
}

/**
 * Reconcile one patient's discharge medications into the medications table.
 *
 * Idempotent and additive: existing rows are never renamed or re-dosed (a care
 * manager may have corrected them by hand), only absent drugs are inserted, and
 * only STOP-marked drugs are discontinued. Safe to call on every save.
 */
/**
 * Per-medication indication map from caseContext.medicationIndications (0086):
 * medicationResolutionKey → the document's stated reason. Empty when absent.
 */
export function medicationIndicationsFromCaseContext(
  caseContext: string | null | undefined
): Map<string, string> {
  const map = new Map<string, string>();
  if (!caseContext) return map;
  try {
    const parsed = JSON.parse(caseContext) as {
      medicationIndications?: Array<{ medication?: unknown; indication?: unknown }>;
    };
    for (const entry of parsed.medicationIndications ?? []) {
      if (
        typeof entry?.medication === 'string' &&
        entry.medication.trim() &&
        typeof entry?.indication === 'string' &&
        entry.indication.trim()
      ) {
        const key = medicationResolutionKey(entry.medication);
        if (key && !map.has(key)) map.set(key, entry.indication.trim());
      }
    }
  } catch {
    // malformed caseContext — no indications
  }
  return map;
}

export async function syncDischargeMedicationsForPatient(
  patientId: string
): Promise<DischargeMedicationSyncResult> {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return EMPTY;

  const dischargeMedications = dischargeMedicationsFromCaseContext(patient.caseContext);
  if (dischargeMedications.length === 0) return EMPTY;

  const existing = await medicationRepository.findByPatientId(patientId, false);
  const indications = medicationIndicationsFromCaseContext(patient.caseContext);

  // 0086: backfill indications onto existing rows the document explains —
  // never overwriting a clinician-entered one.
  for (const row of existing) {
    const indication = indications.get(medicationResolutionKey(row.medicationName));
    if (!indication) continue;
    if (row.indicationSource === 'clinician') continue;
    if (row.indication === indication) continue;
    try {
      await medicationRepository.update(row.id, {
        indication,
        indicationSource: 'discharge_summary',
      });
    } catch (error) {
      logger.warn('Failed to backfill medication indication (non-blocking)', {
        patientId,
        medicationName: row.medicationName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const plan = buildReconciliationPlan({
    dischargeMedications,
    existing: existing.map((row) => ({
      id: row.id,
      medicationName: row.medicationName,
      isActive: row.isActive,
    })),
  });

  // Each medication is written independently. One drug that cannot be stored
  // must not cost the patient the others — the whole point of this sync is that
  // Heather knows about the diuretic, and a failure on an unrelated row used to
  // silently drop every medication after it in the list.
  const failed: string[] = [];
  let inserted = 0;
  for (const med of plan.toInsert) {
    try {
      const indication = indications.get(medicationResolutionKey(med.medicationName)) ?? null;
      await medicationRepository.create({
        patientId,
        medicationName: clamp(med.medicationName, MAX_NAME_CHARS) ?? med.medicationName,
        dosage: clamp(med.dosage, MAX_DOSAGE_CHARS),
        frequency: clamp(med.frequency, MAX_FREQUENCY_CHARS),
        isActive: true,
        // 0073: an inserted drug is new unless the document said otherwise.
        // Leave it null when the line carried no directive — unknown must not
        // masquerade as 'start', or Heather introduces it to the patient as new.
        dischargeDirective: med.direction ?? null,
        // 0086: WHY, in the document's words — never invented.
        indication,
        indicationSource: indication ? 'discharge_summary' : null,
      });
      inserted += 1;
    } catch (error) {
      failed.push(med.medicationName);
      logger.error('Failed to insert one discharge medication; continuing', error, {
        patientId,
        medicationName: med.medicationName,
      });
    }
  }

  let discontinued = 0;
  for (const med of plan.toDiscontinue) {
    try {
      await medicationRepository.deactivate(med.id);
      discontinued += 1;
    } catch (error) {
      failed.push(med.medicationName);
      logger.error('Failed to discontinue one medication; continuing', error, {
        patientId,
        medicationName: med.medicationName,
      });
    }
  }

  // Directive-only updates for drugs already on file (0073). This is where a
  // years-old medication gets marked 'continue' so Heather stops calling it new.
  let directivesUpdated = 0;
  for (const med of plan.toUpdateDirective) {
    try {
      await medicationRepository.setDischargeDirective(med.id, med.direction);
      directivesUpdated += 1;
    } catch (error) {
      logger.error('Failed to record one discharge directive; continuing', error, {
        patientId,
        medicationName: med.medicationName,
        direction: med.direction,
      });
    }
  }

  // 3.3 (2026-08-20): dedupe HERE — the write path where duplicates can be
  // created — instead of on every dashboard GET. The repository now prefers
  // directive > dosage > newest and never deletes a directive-bearing row.
  try {
    await medicationRepository.dedupeByNameForPatient(patientId);
  } catch (error) {
    logger.warn('Medication dedupe after discharge sync failed (non-blocking)', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (
    plan.toInsert.length ||
    plan.toDiscontinue.length ||
    plan.toUpdateDirective.length ||
    plan.unparseable.length
  ) {
    logger.info('Reconciled discharge medications', {
      patientId,
      planned: plan.toInsert.length,
      inserted,
      discontinued,
      failed: failed.length,
      failedNames: failed,
      unparseable: plan.unparseable.length,
      directivesUpdated,
    });
  }

  return { inserted, discontinued, unparseable: plan.unparseable, directivesUpdated };
}

/**
 * Fire-and-forget wrapper for request paths. Enrolment must never fail because
 * medication reconciliation did — the patient record is the thing that matters,
 * and this is recoverable by re-saving or by the backfill script.
 */
export function syncDischargeMedicationsBestEffort(patientId: string): void {
  void syncDischargeMedicationsForPatient(patientId).catch((error) => {
    logger.error('Discharge medication reconciliation failed', error, { patientId });
  });
}
