export interface ClinicalConcernObservation {
  id: string;
  concernId: string;
  patientId: string;
  transcriptId?: string | null;
  escalationId?: string | null;
  source: string;
  // `not_assessed` (CTP #3 Block 1.3): the question was asked and NOT answered.
  // It must never render as a positive finding — see TRAJECTORY_LABELS.
  trajectory: 'new' | 'worsening' | 'unchanged' | 'improving' | 'resolved' | 'not_assessed';
  severity: 'healthy' | 'watch' | 'urgent' | 'emergency';
  summary: string;
  observedAt: string;
  createdAt: string;
}

export interface ClinicalConcern {
  id: string;
  patientId: string;
  canonicalKey: string;
  category: string;
  title: string;
  status: 'active' | 'improving' | 'stable' | 'resolved';
  currentSeverity: 'healthy' | 'watch' | 'urgent' | 'emergency';
  baselineSummary?: string | null;
  currentSummary: string;
  firstObservedAt: string;
  lastObservedAt: string;
  resolvedAt?: string | null;
  observations: ClinicalConcernObservation[];
}

/**
 * How an observation's trajectory reads to a care manager (CTP #3 Block 1.3).
 *
 * `not_assessed` exists because Heather asked and the patient did not answer —
 * on Aug 21 that state was rendered as "shortness of breath new or worse than
 * usual", which Kay flatly denied. It must never read as a positive finding.
 */
export const TRAJECTORY_LABELS: Record<ClinicalConcernObservation['trajectory'], string> = {
  new: 'new',
  worsening: 'worsening',
  unchanged: 'unchanged',
  improving: 'improving',
  resolved: 'resolved',
  not_assessed: 'not assessed on this call',
};
