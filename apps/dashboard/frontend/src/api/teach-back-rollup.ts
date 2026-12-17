import {
  apiFetch,
  type TeachBackCallScore,
  type TeachBackResultRow,
} from '../api';

export interface ComprehensionRollup {
  requiredItems: number;
  correctAtLatest: number;
  correctAfterReteach: number;
  scoredAgreementPct: number | null;
  byItem: Array<{
    itemKey: string;
    latestOutcome: 'correct' | 'partial' | 'incorrect';
    scoredOutcome: 'correct' | 'partial' | 'incorrect' | null;
    attempts: number;
    reTaught: boolean;
    patientWords: string | null;
  }>;
}

export function getPatientTeachBackWithRollup(patientId: string) {
  return apiFetch<{
    results: TeachBackResultRow[];
    diagnosis: string | null;
    callScores: TeachBackCallScore[];
    rollup: ComprehensionRollup | null;
  }>(`/api/patients/${patientId}/teach-back`);
}
