/**
 * The ED wound care lane check, at storage level (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * "Is this patient on the wound care preset?" is asked from apps/api (the
 * assignment guard, the voice context) and may be asked from packages that
 * cannot import apps/api, so the answer lives here, modeled on
 * `ed-transitions-lane.ts`. The apps/api helper (`lib/wound-care/lane.ts`)
 * checks the flag first and then calls this.
 *
 * Exact key match, never a prefix: a later wound preset (the 12-week course)
 * joins the lane only by being named here on purpose.
 *
 * Never throws: a lookup failure reads as "not on the lane", the conservative
 * answer everywhere it is used (no new tool, no new prompt block). Nothing here
 * writes.
 */

import { patientProtocolRepository } from '../repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../repositories/protocol-template-repository';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('wound-care-lane');

export const ED_WOUND_CARE_PRESET_KEY = 'ed_wound_care';

export function isWoundCarePresetKey(presetKey: string | null | undefined): boolean {
  return presetKey === ED_WOUND_CARE_PRESET_KEY;
}

/** Is the patient on an active ed_wound_care protocol? Does NOT check the flag. */
export async function isWoundCareLanePatient(patientId: string): Promise<boolean> {
  if (!patientId) return false;
  try {
    const protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
    for (const protocol of protocols) {
      if (!protocol.templateId) continue;
      const template = await protocolTemplateRepository.findById(protocol.templateId);
      if (isWoundCarePresetKey(template?.presetKey)) return true;
    }
    return false;
  } catch (error) {
    logger.warn('Failed to resolve the wound care lane for a patient', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
