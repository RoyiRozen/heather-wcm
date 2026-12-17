/**
 * Which symptom-check lane a patient is on. Pure. It reads the same facts as
 * the three existing lane tests and changes none of them:
 *
 *   - isEdSmsLanePatient (apps/api/src/lib/ed-sms-prompt.ts, the SMS persona):
 *       ED_DISCHARGE_PROTOCOL_ENABLED AND isEdPatientRecord;
 *   - isEdPatientRecord (apps/api/src/lib/ed-discharge-context.ts, the SMS
 *       knowledge-bank tool): a keyed edDiagnosis OR (flag AND
 *       conditionRoute 'general');
 *   - resolveVoiceProtocol (apps/api/src/lib/voice-phase-config.ts, the phone
 *       prompt) and isEdDischargeVoiceLanePatient (the router's escalation
 *       lane): flag AND conditionRoute 'general'.
 *
 * `ed` only when all of them say ED (flag on and route 'general'); `non_ed`
 * when none does; null when they disagree (a keyed diagnosis with the flag off
 * or another route gets the HF persona and phone prompt but the ED bank by
 * text), and the pathway is then inactive. At runtime the conversation's
 * built lane must also equal this (laneMatchesBuiltPrompt).
 */
import type { SymptomLane } from './types';

/** Mirrors ED_DIAGNOSIS_KEYS in apps/api/src/lib/ed-diagnosis-modules.ts (a test pins them equal). */
export const SYMPTOM_CHECK_ED_DIAGNOSIS_KEYS = [
  'abdominal_pain_normal_workup',
  'chest_pain_normal_workup',
  'infection_antibiotics',
] as const;

export interface LaneFacts {
  edDischargeProtocolEnabled: boolean;
  conditionRoute?: string | null;
  edDiagnosis?: string | null;
}

export function resolveSymptomCheckLane(facts: LaneFacts): SymptomLane | null {
  const voiceEd = facts.edDischargeProtocolEnabled && facts.conditionRoute === 'general';
  const keyed = (SYMPTOM_CHECK_ED_DIAGNOSIS_KEYS as readonly string[]).includes(String(facts.edDiagnosis ?? ''));
  if (voiceEd) return 'ed';
  if (keyed) return null;
  return 'non_ed';
}

/** The conversation's prompt and tools were built for this lane: the pathway runs only when they agree. */
export function laneMatchesBuiltPrompt(resolved: SymptomLane | null, built: SymptomLane | null | undefined): boolean {
  return resolved !== null && built !== null && built !== undefined && resolved === built;
}
