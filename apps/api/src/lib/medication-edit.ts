/**
 * Medication edit/discontinue logic (CC-8).
 *
 * Pure orchestration behind PATCH/DELETE /api/medications/:id — validates the
 * request body against the real medications columns, diffs against the stored
 * row, and produces one medication_changes audit row per changed field. The
 * repository dependency is injected so tests can exercise validation and
 * audit-row assembly without a database (house pattern: calls.ts resolveCallSid).
 *
 * Soft delete: a medication is never hard-deleted from the dashboard.
 * "Discontinue" sets isActive=false, which drops it from every
 * activeOnly=true query path (medicationScopeConditions) — including the
 * active-med list assembled into call context at session build.
 */

import type {
  Medication,
  NewMedication,
  NewMedicationChange,
} from '../../../../packages/storage/src/db';

/** Editable columns on the medications table. Anything else is rejected. */
export const EDITABLE_MEDICATION_FIELDS = [
  'medicationName',
  'dosage',
  'frequency',
  'isActive',
  // 0086 / 3.4: the clinician may correct WHY a drug was prescribed and what
  // discharge said to do with it. indication edits stamp source 'clinician'.
  'indication',
  'dischargeDirective',
] as const;

export type EditableMedicationField = (typeof EDITABLE_MEDICATION_FIELDS)[number];

export interface MedicationEditInput {
  medicationName?: string;
  /** null clears the stored value */
  dosage?: string | null;
  /** null clears the stored value */
  frequency?: string | null;
  isActive?: boolean;
  /** null clears the stored value; a value stamps indicationSource 'clinician'. */
  indication?: string | null;
  /** 'start' | 'continue' | 'change' | 'stop' | null. */
  dischargeDirective?: string | null;
}

export interface MedicationEditRepo {
  findById(id: string): Promise<Medication | undefined>;
  updateWithAudit(
    id: string,
    data: Partial<NewMedication>,
    changes: NewMedicationChange[]
  ): Promise<Medication>;
}

export type MedicationEditOutcome =
  | { ok: true; medication: Medication; auditedChanges: NewMedicationChange[] }
  | { ok: false; status: 400 | 404; error: string };

const MAX_NAME_LENGTH = 100; // varchar(100)
const MAX_VALUE_LENGTH = 50; // varchar(50) for dosage/frequency
const MAX_CHANGED_BY_LENGTH = 100; // varchar(100)

/** Map a changed field to the change_type enum the audit table supports. */
function changeTypeForField(
  field: EditableMedicationField,
  newValue: unknown
): NewMedicationChange['changeType'] {
  switch (field) {
    case 'dosage':
      return 'dosage_changed';
    case 'frequency':
      return 'frequency_changed';
    case 'isActive':
      return newValue === false ? 'removed' : 'added';
    case 'medicationName':
    default:
      // Closest fit in the enum for a rename/correction.
      return 'reconciled';
  }
}

/**
 * Validate a PATCH body. Returns normalized updates or a 400-worthy error.
 * Exported for direct unit testing.
 */
export function validateMedicationEdit(
  body: unknown
): { ok: true; updates: MedicationEditInput } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }

  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);

  const unknownKeys = keys.filter(
    (k) => !(EDITABLE_MEDICATION_FIELDS as readonly string[]).includes(k)
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `Unknown or non-editable field(s): ${unknownKeys.join(', ')}. Editable fields: ${EDITABLE_MEDICATION_FIELDS.join(', ')}`,
    };
  }
  if (keys.length === 0) {
    return {
      ok: false,
      error: `No editable fields provided. Editable fields: ${EDITABLE_MEDICATION_FIELDS.join(', ')}`,
    };
  }

  const updates: MedicationEditInput = {};

  if ('medicationName' in record) {
    const value = record.medicationName;
    if (typeof value !== 'string' || value.trim().length === 0) {
      return { ok: false, error: 'medicationName must be a non-empty string' };
    }
    if (value.trim().length > MAX_NAME_LENGTH) {
      return { ok: false, error: `medicationName must be at most ${MAX_NAME_LENGTH} characters` };
    }
    updates.medicationName = value.trim();
  }

  for (const field of ['dosage', 'frequency'] as const) {
    if (field in record) {
      const value = record[field];
      if (value === null || (typeof value === 'string' && value.trim().length === 0)) {
        updates[field] = null; // explicit clear
      } else if (typeof value === 'string') {
        if (value.trim().length > MAX_VALUE_LENGTH) {
          return { ok: false, error: `${field} must be at most ${MAX_VALUE_LENGTH} characters` };
        }
        updates[field] = value.trim();
      } else {
        return { ok: false, error: `${field} must be a string or null` };
      }
    }
  }

  if ('isActive' in record) {
    if (typeof record.isActive !== 'boolean') {
      return { ok: false, error: 'isActive must be a boolean' };
    }
    updates.isActive = record.isActive;
  }

  if ('indication' in record) {
    const value = record.indication;
    if (value === null || (typeof value === 'string' && value.trim().length === 0)) {
      updates.indication = null;
    } else if (typeof value === 'string') {
      if (value.trim().length > 500) {
        return { ok: false, error: 'indication must be at most 500 characters' };
      }
      updates.indication = value.trim();
    } else {
      return { ok: false, error: 'indication must be a string or null' };
    }
  }

  if ('dischargeDirective' in record) {
    const value = record.dischargeDirective;
    const allowed = ['start', 'continue', 'change', 'stop'];
    if (value === null || (typeof value === 'string' && value.trim().length === 0)) {
      updates.dischargeDirective = null;
    } else if (typeof value === 'string' && allowed.includes(value.trim().toLowerCase())) {
      updates.dischargeDirective = value.trim().toLowerCase();
    } else {
      return { ok: false, error: `dischargeDirective must be one of: ${allowed.join(', ')} (or null)` };
    }
  }

  return { ok: true, updates };
}

/**
 * Apply a validated edit to a medication, appending one audit row per changed
 * field (atomically with the update, via repo.updateWithAudit).
 */
export async function applyMedicationEdit(
  repo: MedicationEditRepo,
  medicationId: string,
  body: unknown,
  changedBy: string,
  changeReason?: string
): Promise<MedicationEditOutcome> {
  const validated = validateMedicationEdit(body);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error };
  }

  const existing = await repo.findById(medicationId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Medication not found' };
  }

  const { updates } = validated;
  const set: Partial<NewMedication> = {};
  const auditedChanges: NewMedicationChange[] = [];
  const changedByValue = (changedBy || 'dashboard').slice(0, MAX_CHANGED_BY_LENGTH);
  const now = new Date();

  for (const field of EDITABLE_MEDICATION_FIELDS) {
    if (!(field in updates)) continue;
    const newValue = updates[field] as string | boolean | null;
    const oldValue = existing[field] as string | boolean | null;
    // Normalize null/undefined so "clear an already-empty field" is a no-op.
    if ((oldValue ?? null) === (newValue ?? null)) continue;

    (set as Record<string, unknown>)[field] = newValue;
    auditedChanges.push({
      patientId: existing.patientId,
      medicationId: existing.id,
      changeType: changeTypeForField(field, newValue),
      oldValue: oldValue == null ? null : String(oldValue),
      newValue: newValue == null ? null : String(newValue),
      changedBy: changedByValue,
      changeReason: changeReason ?? `dashboard_edit:${field}`,
      changedAt: now,
    });
  }

  if (auditedChanges.length === 0) {
    // Nothing actually changed — succeed without touching the DB.
    return { ok: true, medication: existing, auditedChanges: [] };
  }

  // 0086: a clinician-entered (or cleared) indication owns the field.
  if ('indication' in set) {
    (set as Record<string, unknown>).indicationSource =
      set.indication == null ? null : 'clinician';
  }

  const medication = await repo.updateWithAudit(medicationId, set, auditedChanges);
  return { ok: true, medication, auditedChanges };
}

/**
 * Soft-delete (discontinue) a medication: sets isActive=false and appends a
 * 'removed' audit row. Backs DELETE /api/medications/:id.
 */
export async function discontinueMedication(
  repo: MedicationEditRepo,
  medicationId: string,
  changedBy: string
): Promise<MedicationEditOutcome> {
  return applyMedicationEdit(
    repo,
    medicationId,
    { isActive: false },
    changedBy,
    'dashboard_discontinue'
  );
}
