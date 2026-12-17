/**
 * The ED red-flag lists, resolved for the deferred conversation safety audit
 * (Plan 5.4, dark behind FEATURE_ED_TRANSITIONS).
 *
 * WHY A RESOLVER RATHER THAN A COLUMN. The audit runs minutes after the call,
 * in `packages/triage`, which deliberately has no dependency on `apps/api` —
 * and the red-flag lists are built in `apps/api` (`ed-diagnosis-modules` +
 * `ed-discharge-context`). Persisting them on the run would need a migration
 * for data that is already derivable, so the audit takes an injectable
 * resolver instead and this module is the only implementation of it.
 *
 * WHAT IT RETURNS. For a patient with a keyed ED diagnosis, that module's
 * `emergent` + `urgent` lists (`source: 'keyed'`). For an ED patient without
 * one, the generic module built from their own discharge document
 * (`source: 'discharge_document'`). For everybody else — every HF patient,
 * every WCM study-arm patient, and every call made with the flag off — `null`,
 * which leaves the audit prompt byte-identical to what it has always been.
 *
 * Never throws: any failure resolves to null, because a red-flag lookup must
 * never take down a safety audit.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import type { ConversationAuditRun } from '../../../../packages/storage/src/schema';
import type { EdRedFlagAuditContext } from '../../../../packages/triage/src/conversation-safety-audit';
import {
  buildGenericEdModuleFromDischarge,
  getEdDiagnosisModule,
  isEdDiagnosisKey,
  type RedFlag,
} from './ed-diagnosis-modules';
import { buildEdDischargeContextForPatient } from './ed-discharge-context';
import { loadReviewedUniversalRedFlags } from './ed-universal-red-flags';
import { isEdTransitionsPatient } from './ed-transitions-post-call';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('ed-audit-red-flags');

/** A module's `RedFlag[]` in the audit's own `{ key, text }` shape (EN). */
function toAuditFlags(flags: readonly RedFlag[]): Array<{ key: string; text: string }> {
  return flags
    .map((flag) => ({ key: flag.key, text: (flag.en ?? '').trim() }))
    .filter((flag) => flag.key && flag.text);
}

/**
 * The resolver the audit drivers inject. `run.patientId` is the only input it
 * needs; a run with no patient (an unlinked transcript) resolves to null.
 */
export async function resolveEdRedFlagsForAuditRun(
  run: Pick<ConversationAuditRun, 'patientId'>
): Promise<EdRedFlagAuditContext | null> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return null;
  const patientId = run.patientId;
  if (!patientId) return null;

  try {
    const patient = await patientRepository.findById(patientId).catch(() => null);
    if (!patient) return null;

    // LANE FIRST, both branches. The audit input is serialized straight into
    // the audit prompt, so a non-null answer here is a PROMPT CHANGE for that
    // call. The three WCM study arms are keyed-diagnosis ED patients, so a
    // lane check placed below the keyed branch would have let them through:
    // flipping the flag in the WCM org would have changed the IRB-frozen
    // arms' audit prompt. Every non-transitions patient — HF, WCM study, and
    // anyone with the flag off — leaves with null and an unchanged prompt.
    if (!(await isEdTransitionsPatient(patientId).catch(() => false))) return null;

    // The keyed module: the fastest and most specific answer, and the only one
    // that needs no document read.
    if (isEdDiagnosisKey(patient.edDiagnosis)) {
      const module = getEdDiagnosisModule(patient.edDiagnosis);
      return {
        source: 'keyed',
        emergent: toAuditFlags(module.redFlags.emergent),
        urgent: toAuditFlags(module.redFlags.urgent),
      };
    }

    // No keyed diagnosis: the document-grounded generic module, built from the
    // patient's own discharge summary.
    const { context } = await buildEdDischargeContextForPatient(patientId);
    const module = buildGenericEdModuleFromDischarge(context, loadReviewedUniversalRedFlags());
    if (!module) return null;

    const emergent = toAuditFlags(module.redFlags.emergent);
    const urgent = toAuditFlags(module.redFlags.urgent);
    if (emergent.length === 0 && urgent.length === 0) return null;

    return { source: 'discharge_document', emergent, urgent };
  } catch (error) {
    logger.warn('Could not resolve ED red flags for a safety audit run', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
