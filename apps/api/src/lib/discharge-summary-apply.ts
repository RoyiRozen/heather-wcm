/**
 * Apply a parsed discharge summary to a patient — the shared back half of
 * POST /api/patient-discharge-summary (extracted verbatim, close the loop C3.4)
 * so an EHR discharge (apps/api/src/lib/ehr/ingest.ts) goes through exactly the
 * same caseContext merge, patient-field fill, HF-profile update and medication
 * row sync as an uploaded file. Never duplicate this logic.
 *
 * Existing chart values always win over the document (preferExistingValue).
 * Two knobs the callers decide, because they change what Heather says about
 * medicines:
 *   - medicationBuckets: which of the four medication buckets to persist (the
 *     upload route passes dischargeMedicationBucketsToPersist(FEATURE_ED_TRANSITIONS)).
 *   - syncMedicationRows: whether to reconcile the `medications` rows (the upload
 *     route passes shouldSyncDischargeMedicationRows(...); EHR ingest passes true
 *     ONLY for demo-org patients until the §11 item 8 product decision).
 * `suggestedMedicationBuckets` lets EHR ingest supply the buckets from the
 * structured MedicationRequests instead of the text parser.
 */
import { eq } from 'drizzle-orm';
import { createLogger } from '../../../../packages/common/src/logger';
import { db, patients, type Patient } from '../../../../packages/storage/src/db';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import type { DischargeAutofillSuggestions, DischargeSummaryParsed } from './discharge-parser';
import { syncDischargeMedicationsBestEffort } from './discharge-medication-sync';
import { buildDischargeMedicationBucketPatch, type DischargeMedicationBucket } from './discharge-upload-buckets';

const logger = createLogger('discharge-summary-apply');

export function preferExistingValue<T>(existing: T | null | undefined, next: T | undefined): T | undefined {
  if (existing === undefined || existing === null || existing === '') {
    return next;
  }
  return existing;
}

// ============================================================================
// ED pilot program invariant 6: caseContext keys that one writer owns
// ============================================================================

/**
 * caseContext keys that one writer owns, so a whole-caseContext write (the
 * dashboard's PATCH, the discharge apply) must carry them forward from the
 * stored row instead of erasing them: `contactPreferences` ("no texts", written
 * only by contact-preferences-tool.ts), `callPlan` and `callPlanCondition` (the
 * call plan runner), and `dischargeSummary.paperFacts` (the paper-facts page
 * check, through the chart write).
 */
export const OWNED_CASE_CONTEXT_KEYS = ['contactPreferences', 'callPlan', 'callPlanCondition'] as const;

/** A caseContext as an object: a JSON string or an object; null for anything else (invalid JSON carries nothing). */
export function caseContextObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    if (value.trim().length === 0) return null;
    try {
      return caseContextObject(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function hasKey(record: Record<string, unknown> | null | undefined, key: string): boolean {
  return !!record && Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;
}

/** Set `key` on `target` from `source` (deleted when the source has none). */
function takeFrom(target: Record<string, unknown>, source: Record<string, unknown> | null, key: string): void {
  if (source && hasKey(source, key)) target[key] = source[key];
  else delete target[key];
}

function storedPaperFacts(stored: Record<string, unknown> | null): unknown {
  const summary = caseContextObject(stored?.dischargeSummary);
  return summary && hasKey(summary, 'paperFacts') ? summary.paperFacts : undefined;
}

/**
 * PATCH /api/patients/:id: the payload's caseContext with the owned keys taken
 * from the stored row (re-read right before the write), never from a possibly
 * stale page:
 *   - contactPreferences and callPlan: always the stored value (absent when none is stored);
 *   - callPlanCondition: the payload's value only when it differs from the
 *     stored one (an RA's Change), otherwise the stored value;
 *   - dischargeSummary.paperFacts: always the stored value.
 * Returns the next object and whether anything changed. Never mutates its inputs.
 */
export function carryOwnedKeysForPatch(
  payload: Record<string, unknown>,
  stored: Record<string, unknown> | null
): { next: Record<string, unknown>; changed: boolean } {
  const next: Record<string, unknown> = { ...payload };
  const before = JSON.stringify(payload);
  takeFrom(next, stored, 'contactPreferences');
  takeFrom(next, stored, 'callPlan');
  const conditionChanged =
    hasKey(payload, 'callPlanCondition') &&
    JSON.stringify(payload.callPlanCondition) !== JSON.stringify(stored?.callPlanCondition);
  if (!conditionChanged) takeFrom(next, stored, 'callPlanCondition');
  const paperFacts = storedPaperFacts(stored);
  const summary = caseContextObject(next.dischargeSummary);
  if (summary) {
    const carried: Record<string, unknown> = { ...summary };
    if (paperFacts !== undefined) carried.paperFacts = paperFacts;
    else delete carried.paperFacts;
    next.dischargeSummary = carried;
  } else if (paperFacts !== undefined) {
    next.dischargeSummary = { paperFacts };
  }
  return { next, changed: JSON.stringify(next) !== before };
}

/**
 * The discharge apply: contactPreferences, callPlan and callPlanCondition come
 * from the stored row (re-read right before the write); dischargeSummary (and
 * its paperFacts) is the new parse, as built. A stored caseContext that is not
 * a JSON object carries nothing. Never mutates its input.
 */
export function carryOwnedKeysForApply(
  built: Record<string, unknown>,
  stored: Record<string, unknown> | null
): Record<string, unknown> {
  if (!stored) return built;
  const next: Record<string, unknown> = { ...built };
  for (const key of OWNED_CASE_CONTEXT_KEYS) takeFrom(next, stored, key);
  return next;
}

export function dedupeStringArray(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
}

export interface ApplyParsedDischargeSummaryInput {
  patient: Patient;
  parsed: DischargeSummaryParsed;
  suggestions: DischargeAutofillSuggestions;
  medicationBuckets: readonly DischargeMedicationBucket[];
  syncMedicationRows: boolean;
  suggestedMedicationBuckets?: Partial<Record<DischargeMedicationBucket, string[]>>;
}

export async function applyParsedDischargeSummary(input: ApplyParsedDischargeSummaryInput): Promise<void> {
  const { patient, parsed, suggestions } = input;
  const patientId = patient.id;

  let existingContext: Record<string, any> = {};
  if (patient.caseContext) {
    try {
      existingContext = JSON.parse(patient.caseContext);
    } catch (parseError) {
      logger.warn('Failed to parse existing caseContext during discharge upload', {
        patientId,
        error: parseError instanceof Error ? parseError.message : 'Unknown error',
      });
    }
  }

  const suggestedContext = suggestions.caseContext || {};
  const existingHospitalizations = Array.isArray(existingContext.recentHospitalizations)
    ? existingContext.recentHospitalizations
    : [];
  const suggestedHospitalizations = Array.isArray(suggestedContext.recentHospitalizations)
    ? suggestedContext.recentHospitalizations
    : [];
  const recentHospitalizations = [...existingHospitalizations, ...suggestedHospitalizations]
    .filter(Boolean)
    .filter((entry, index, entries) => index === entries.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(entry)));


  const updatedContext = {
    ...existingContext,
    firstName: preferExistingValue(existingContext.firstName ?? patient.firstName, suggestedContext.firstName),
    lastName: preferExistingValue(existingContext.lastName ?? patient.lastName, suggestedContext.lastName),
    diagnosis: preferExistingValue(existingContext.diagnosis, suggestedContext.diagnosis),
    diseasePhase: preferExistingValue(existingContext.diseasePhase ?? patient.diseasePhase, suggestedContext.diseasePhase),
    hospital: preferExistingValue(existingContext.hospital, suggestedContext.hospital),
    attending: preferExistingValue(existingContext.attending, suggestedContext.attending),
    medications: dedupeStringArray(existingContext.medications).length > 0
      ? dedupeStringArray(existingContext.medications)
      : dedupeStringArray(suggestedContext.medications),
    // ADD-G G3: the parser returns FOUR medication buckets, and
    // `dischargeMedicationsFromCaseContext` reads all four to stamp the discharge
    // directive onto the medication rows. Only start/stop were ever carried through
    // here, so an uploaded summary whose drugs were "keep taking" or "dose changed"
    // produced rows with a NULL directive — and the ED meds stage then read those
    // drugs as bare names, with no continue/changed to say.
    //
    // That is a pre-existing bug on ALL lanes, and fixing it changes the medication
    // lines Heather speaks, so it is gated: flag OFF persists exactly the legacy two
    // buckets (byte-identical stored caseContext), flag ON persists all four.
    ...buildDischargeMedicationBucketPatch({
      existing: existingContext,
      suggested: { ...suggestedContext, ...(input.suggestedMedicationBuckets ?? {}) },
      dedupe: dedupeStringArray,
      buckets: input.medicationBuckets,
    }),
    allergies: dedupeStringArray(existingContext.allergies).length > 0
      ? dedupeStringArray(existingContext.allergies)
      : dedupeStringArray(suggestedContext.allergies),
    warningSymptoms: dedupeStringArray(existingContext.warningSymptoms).length > 0
      ? dedupeStringArray(existingContext.warningSymptoms)
      : dedupeStringArray(suggestedContext.warningSymptoms),
    followUp: dedupeStringArray(existingContext.followUp).length > 0
      ? dedupeStringArray(existingContext.followUp)
      : dedupeStringArray(suggestedContext.followUp),
    followUpsStructured:
      Array.isArray(existingContext.followUpsStructured) && existingContext.followUpsStructured.length > 0
        ? existingContext.followUpsStructured
        : (suggestedContext.followUpsStructured ?? []),
    backgroundInfo: preferExistingValue(existingContext.backgroundInfo, suggestedContext.backgroundInfo),
    briefNarrative: preferExistingValue(existingContext.briefNarrative, suggestedContext.briefNarrative),
    dischargeInstructions: preferExistingValue(existingContext.dischargeInstructions, suggestedContext.dischargeInstructions),
    ejectionFraction: preferExistingValue(existingContext.ejectionFraction, suggestedContext.ejectionFraction),
    dischargeDate: preferExistingValue(
      existingContext.dischargeDate ?? (patient.dischargeDate ? patient.dischargeDate.toISOString().slice(0, 10) : undefined),
      suggestions.patient.dischargeDate,
    ),
    recentHospitalizations,
    rawDocument: parsed.rawText,
    dischargeSummary: parsed,
  };

  // Program invariant 6: re-read the stored row right before the one write and
  // carry the keys other writers own ("no texts", the call plan) from it, so a
  // stale `patient` never erases them. The paper facts are the new parse's.
  const storedRow = await patientRepository.findById(patientId);
  const toWrite = carryOwnedKeysForApply(updatedContext, caseContextObject(storedRow?.caseContext));
  const contextStr = JSON.stringify(toWrite);
  await patientRepository.updateCaseContext(patientId, contextStr);

  const patientUpdate: Record<string, any> = {};
  if (!patient.firstName && suggestions.patient.firstName) patientUpdate.firstName = suggestions.patient.firstName;
  if (!patient.lastName && suggestions.patient.lastName) patientUpdate.lastName = suggestions.patient.lastName;
  if (!patient.mrn && suggestions.patient.mrn) patientUpdate.mrn = suggestions.patient.mrn;
  if (!patient.dischargeDate && suggestions.patient.dischargeDate) {
    patientUpdate.dischargeDate = new Date(suggestions.patient.dischargeDate);
  }
  if ((!patient.diseasePhase || patient.diseasePhase === 'unknown') && suggestions.patient.diseasePhase) {
    patientUpdate.diseasePhase = suggestions.patient.diseasePhase;
  }
  // 4.1 / 0087: the summary's discharge weight may fill an empty baseline
  // AND may overwrite one promoted from a first self-report — a measured
  // discharge weight beats a phone-reported number. It never overwrites a
  // clinician-entered baseline.
  if (
    suggestions.patient.baselineWeightLbs &&
    (!patient.baselineWeightLbs || patient.baselineWeightSource === 'first_self_report')
  ) {
    patientUpdate.baselineWeightLbs = suggestions.patient.baselineWeightLbs;
    patientUpdate.baselineWeightSource = 'discharge_summary';
    const asOf = suggestions.patient.baselineWeightAsOf ?? suggestions.patient.dischargeDate;
    if (asOf) {
      patientUpdate.baselineWeightAsOf = new Date(asOf);
    }
  }

  if (Object.keys(patientUpdate).length > 0) {
    await db
      .update(patients)
      .set({
        ...patientUpdate,
        updatedAt: new Date(),
      })
      .where(eq(patients.id, patientId));
  }

  // Also persist key HF-related discharge information into structured HF profile
  try {
    const existingHfProfile = await hfPatientProfileRepository.findByPatientId(patientId);
    const suggestedProfile = suggestions.hfProfile || {};
    const hfPayload: Record<string, any> = {
      briefNarrative: preferExistingValue(existingHfProfile?.briefNarrative, suggestedProfile.briefNarrative),
      dischargeInstructions: preferExistingValue(existingHfProfile?.dischargeInstructions, suggestedProfile.dischargeInstructions),
      comorbidities: preferExistingValue(existingHfProfile?.comorbidities, suggestedProfile.comorbidities),
      stageOfChange: preferExistingValue(existingHfProfile?.stageOfChange, suggestedProfile.stageOfChange),
      lvefPercent: preferExistingValue(existingHfProfile?.lvefPercent, suggestedProfile.lvefPercent),
      hfType:
        existingHfProfile?.hfType && existingHfProfile.hfType !== 'unknown'
          ? existingHfProfile.hfType
          : suggestedProfile.hfType,
      nyhaClass:
        existingHfProfile?.nyhaClass && existingHfProfile.nyhaClass !== 'unknown'
          ? existingHfProfile.nyhaClass
          : suggestedProfile.nyhaClass,
      // 4.2: fluid/sodium limits from the document — the numbers that made
      // Nadine's 'productive call' possible. Existing chart values win.
      fluidTargetMl: preferExistingValue(existingHfProfile?.fluidTargetMl, suggestedProfile.fluidTargetMl),
      sodiumTargetMg: preferExistingValue(existingHfProfile?.sodiumTargetMg, suggestedProfile.sodiumTargetMg),
    };

    if (Object.values(hfPayload).some((value) => value !== undefined && value !== null && value !== '')) {
      await hfPatientProfileRepository.upsertForPatient(patientId, hfPayload);
    }
  } catch (hfError) {
    logger.warn('Failed to update HF profile from discharge summary', {
      patientId,
      error: hfError instanceof Error ? hfError.message : 'Unknown error',
    });
  }

  // ADD-G G3: reconcile the document's medications into the `medications`
  // rows, where the discharge directive lives.
  //
  // Patient create and case-context save already do this; this endpoint
  // never did, so the G1 two-click path (create the patient, then upload
  // the packet) left the rows untouched. `ed-discharge-context.ts` reads
  // the ROWS for the continue / stop / changed / new labels and only falls
  // back to the flat text list when there are none — so without this the
  // ED meds stage could speak a bare drug name with no directive attached
  // while the document plainly said "stop taking this one".
  //
  // Best-effort by construction: the upload has already been stored, and a
  // reconciliation failure must not turn a successful upload into a 500.
  //
  // Gated with the bucket fix above: the sync writes discharge directives onto
  // rows that HF and the IRB-frozen WCM ED arms read, so flag OFF must make no
  // call at all — exactly as before this branch.
  if (input.syncMedicationRows) {
    syncDischargeMedicationsBestEffort(patientId);
  }
}
