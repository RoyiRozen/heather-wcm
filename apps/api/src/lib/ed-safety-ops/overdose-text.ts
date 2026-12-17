/**
 * The ED overdose checks (packages/triage/src/ed-pilot/overdose-text.ts) with
 * the acetaminophen limit read from clinical/ed_medication_limits.v1.json.
 */
import {
  ACETAMINOPHEN_OTC_MAX_MG_PER_24H,
  detectAcetaminophenOverdose as detectWithLimit,
  type AcetaminophenOverdoseFinding,
} from '../../../../../packages/triage/src/ed-pilot/overdose-text';
import { loadEdMedicationLimits } from './medication-limits';

export {
  mentionsMedicineAmount,
  mentionsAcetaminophen,
  type AcetaminophenOverdoseBasis,
  type AcetaminophenOverdoseFinding,
} from '../../../../../packages/triage/src/ed-pilot/overdose-text';

function acetaminophenDailyMax(): number {
  try {
    const row = loadEdMedicationLimits()?.limits.find((l) => l.id === 'acetaminophen');
    return row?.otcMaxMgPer24h ?? ACETAMINOPHEN_OTC_MAX_MG_PER_24H;
  } catch {
    return ACETAMINOPHEN_OTC_MAX_MG_PER_24H;
  }
}

/** Acetaminophen taken above the safe daily limit (the limits file's maximum), or null. */
export function detectAcetaminophenOverdose(text: string, maxMgPer24h: number = acetaminophenDailyMax()): AcetaminophenOverdoseFinding | null {
  return detectWithLimit(text, maxMgPer24h);
}
