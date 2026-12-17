/**
 * checkAndEscalateSymptoms (the HF cascade's after-call keyword scan) when
 * the symptom check is active (sibling 5.4): read the patient's own turns
 * only (today it reads Heather's too, so "blood pressure" matched "pressure"),
 * and skip a keyword that names a symptom a check already decided on that
 * call. A floor sign anywhere in the patient's turns still alerts as today.
 * Pure.
 */
import { detectSymptomMentions, type NamedFloorNet } from './detect';
import type { SymptomCheckConfig, SymptomFamily, SymptomLane } from './types';

export interface ChecklistKeywordFilter {
  patientText: string;
  skipKeyword(keyword: string): boolean;
}

export function checklistKeywordFilter(
  config: SymptomCheckConfig,
  i: { lane: SymptomLane; patientTurns: readonly string[]; decidedFamilies: readonly SymptomFamily[]; floorNets?: readonly NamedFloorNet[] }
): ChecklistKeywordFilter {
  const patientText = i.patientTurns.join(' ');
  const floor = i.patientTurns.some((turn) => {
    try {
      return Boolean(detectSymptomMentions(config, turn, { lane: i.lane, floorNets: i.floorNets }).floor);
    } catch {
      return true;
    }
  });
  const decided = new Set(i.decidedFamilies);
  return {
    patientText,
    skipKeyword(keyword: string): boolean {
      if (floor || decided.size === 0) return false;
      try {
        return detectSymptomMentions(config, keyword, { lane: i.lane }).families.some((f) => decided.has(f));
      } catch {
        return false;
      }
    },
  };
}
