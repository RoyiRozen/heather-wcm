/**
 * Which medication buckets does the discharge-summary UPLOAD endpoint persist?
 *
 * `POST /api/patient-discharge-summary` has always flattened only two of the
 * parser's four medication buckets into the stored `caseContext`:
 * `medicationsToStart` and `medicationsToStop`. The "keep taking" and "dose
 * changed" buckets were dropped on the floor, so a drug the document plainly
 * marked as continuing reached the medication rows with a NULL discharge
 * directive — and the ED medication stage then read it as a bare drug name.
 *
 * That is a pre-existing bug on ALL lanes (HF and the IRB-frozen WCM ED study
 * arms included). Fixing it changes the directives stamped onto medication
 * rows, which changes the medication lines Heather speaks — a prompt-surface
 * change. So the fix lands ONLY behind `FEATURE_ED_TRANSITIONS`, and this
 * module is the one place that decides. Flag OFF must reproduce the old
 * two-bucket behaviour byte for byte.
 *
 * Pure by construction: no env read, no storage, no clock. The caller passes
 * the flag state in.
 */

/** Every medication bucket the discharge parser can produce. */
export const ALL_DISCHARGE_MEDICATION_BUCKETS = [
  'medicationsToStart',
  'medicationsToStop',
  'medicationsToContinue',
  'medicationsToChange',
] as const;

export type DischargeMedicationBucket = (typeof ALL_DISCHARGE_MEDICATION_BUCKETS)[number];

/**
 * The buckets the upload endpoint flattened into `caseContext` before this
 * branch. Frozen: this is the pre-branch contract for HF and WCM.
 */
export const LEGACY_DISCHARGE_MEDICATION_BUCKETS: readonly DischargeMedicationBucket[] = [
  'medicationsToStart',
  'medicationsToStop',
];

/**
 * Buckets to persist on a discharge-summary upload.
 *
 * @param edTransitionsEnabled `isFeatureEnabled('FEATURE_ED_TRANSITIONS')`
 * @returns the legacy two buckets when the flag is off; all four when it is on.
 */
export function dischargeMedicationBucketsToPersist(
  edTransitionsEnabled: boolean
): readonly DischargeMedicationBucket[] {
  return edTransitionsEnabled
    ? ALL_DISCHARGE_MEDICATION_BUCKETS
    : LEGACY_DISCHARGE_MEDICATION_BUCKETS;
}

/**
 * Does the upload endpoint reconcile the document's medications into the
 * `medications` rows? Same gate, same reason: the sync writes discharge
 * directives onto rows that HF and WCM calls read.
 */
export function shouldSyncDischargeMedicationRows(edTransitionsEnabled: boolean): boolean {
  return edTransitionsEnabled;
}

/**
 * Build the medication-bucket slice of the updated caseContext.
 *
 * Existing values win over freshly suggested ones, exactly as the endpoint has
 * always done; the only variable is WHICH keys appear at all. A bucket that is
 * not selected is absent from the returned object, so spreading the result over
 * the existing context leaves any previously stored value untouched — flag OFF
 * is byte-identical to the pre-branch endpoint.
 */
export function buildDischargeMedicationBucketPatch(params: {
  existing: Record<string, unknown>;
  suggested: Record<string, unknown>;
  dedupe: (values: unknown) => string[];
  buckets: readonly DischargeMedicationBucket[];
}): Record<string, string[]> {
  const { existing, suggested, dedupe, buckets } = params;
  const patch: Record<string, string[]> = {};
  for (const bucket of buckets) {
    const existingValues = dedupe(existing[bucket]);
    patch[bucket] = existingValues.length > 0 ? existingValues : dedupe(suggested[bucket]);
  }
  return patch;
}
