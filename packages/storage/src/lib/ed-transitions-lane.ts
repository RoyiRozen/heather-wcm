/**
 * The ED transitions lane check, at storage level (FEATURE_ED_TRANSITIONS).
 *
 * "Is this patient on an ED transitions preset?" is asked from three layers —
 * apps/api (`ed-transitions-post-call.ts` `isEdTransitionsPatient`),
 * packages/triage (the coverage tool, the escalation paging path, the
 * appointment tools) and packages/scheduler (protocol completion). The
 * packages-level callers cannot import apps/api, so the answer lives here,
 * where every layer may reach it, and the apps/api helper stays the one the
 * voice layer already calls.
 *
 * Never throws: a lookup failure reads as "not on the lane", which is the
 * conservative answer everywhere it is used (no new tool, no new row, no new
 * queue entry). Nothing here writes.
 */

import { patientProtocolRepository } from '../repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../repositories/protocol-template-repository';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('ed-transitions-lane');

/**
 * The transitions presets. The addendum's one-patient proof runs on
 * `ed_transitions_7day`; the prefix keeps a later `ed_*` transitions preset on
 * the same lane without another edit at every call site.
 */
export const ED_TRANSITIONS_PRESET_PREFIX = 'ed_transitions';

export function isEdTransitionsPresetKey(presetKey: string | null | undefined): boolean {
  return (presetKey ?? '').startsWith(ED_TRANSITIONS_PRESET_PREFIX);
}

/**
 * Is the patient on an active ED transitions protocol? Used to gate the
 * Heather action ledger's call sites so an HF or WCM study-arm patient in a
 * flag-on org never gains a row.
 */
export async function isEdTransitionsLanePatient(patientId: string): Promise<boolean> {
  if (!patientId) return false;
  try {
    const protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
    for (const protocol of protocols) {
      if (!protocol.templateId) continue;
      const template = await protocolTemplateRepository.findById(protocol.templateId);
      if (isEdTransitionsPresetKey(template?.presetKey)) return true;
    }
    return false;
  } catch (error) {
    logger.warn('Failed to resolve the ED transitions lane for a patient', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
