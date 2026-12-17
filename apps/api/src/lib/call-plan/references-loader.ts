/**
 * Papers-first call plan (WS-D): the reference index from the committed files,
 * through their own loaders (each fails closed to null and is cached for the
 * process): Brock's knowledge bank and medication reference, WS-B's where-to-go
 * table and WS-F's medication limits. A missing file only means fewer citable
 * entries; the validator then fills less and drops more.
 */
import { loadEdKnowledgeBank, loadEdMedicationReference } from '../ed-knowledge';
import { loadEdMedicationLimits } from '../ed-safety-ops/medication-limits';
import { loadWhereToGoConfig } from '../../../../../packages/triage/src/where-to-go/config';
import { buildCallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/references';
import type { CallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/inputs';

let cached: CallPlanReferenceIndex | null = null;

export function loadCallPlanReferences(): CallPlanReferenceIndex {
  cached ??= buildCallPlanReferenceIndex({
    bank: loadEdKnowledgeBank(),
    medicines: loadEdMedicationReference(),
    whereToGo: loadWhereToGoConfig(),
    limits: loadEdMedicationLimits()?.limits ?? [],
  });
  return cached;
}

/** Test seam. */
export function resetCallPlanReferencesCache(): void {
  cached = null;
}
