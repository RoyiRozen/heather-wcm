/**
 * Care loops client (close the loop, FEATURE_CARE_LOOPS).
 *
 * Mirrors `apps/api/src/routes/care-loops.ts` and the view in
 * `apps/api/src/lib/care-loops/view.ts`. The server resolves the caller's org
 * scope; every endpoint but /status 404s with the flag off.
 */
import { apiFetch } from '../api';

export type CareLoopKind =
  | 'followup_visit'
  | 'prescription_fill'
  | 'prior_auth'
  | 'referral_received'
  | 'dme_delivery'
  | 'home_health_start'
  | 'pending_result'
  | 'records_to_pcp'
  | 'coverage_active'
  | 'transport'
  | 'instructions_understood';

export type CareLoopStatus = 'open' | 'working' | 'waiting_external' | 'closed_verified' | 'closed_reported' | 'handed_off' | 'waived' | 'cancelled';

export type EvidencePill =
  | 'EHR'
  | 'Payer'
  | 'Pharmacy call'
  | 'Clinic call'
  | 'Supplier call'
  | 'Agency call'
  | 'Ride line call'
  | 'Care team'
  | 'Patient said'
  | 'Teach-back';

export interface DischargePlanLoop {
  id: string;
  kind: CareLoopKind;
  title: string;
  group: 'done' | 'in_progress' | 'needs_you';
  status: CareLoopStatus;
  evidence: { pill: EvidencePill; testMode: boolean; mockPayer: boolean } | null;
  dueBy: string | null;
  nextCheckAt: string | null;
  patientAsks: number;
  openAsk: string | null;
  lastSkipReason: string | null;
  proposal: { actionId: string; summary: string; state: 'awaiting_approval' | 'approved' | 'executed' | 'declined' } | null;
  handoff: { actionId: string; reason: string | null; proposedAction: string | null; summary: string } | null;
  attemptLog: Array<{ at: string; text: string }>;
  closedAt: string | null;
}

export interface CareLoopKindMetrics {
  identified: number;
  closedVerified: number;
  closedReported: number;
  handedOff: number;
  waived: number;
  open: number;
  resolvedAlone: number;
  autonomousResolutionRatePct: number | null;
  verifiedClosureRatePct: number | null;
  medianHoursToClosure: number | null;
  patientAsksPerClosedLoop: number | null;
  careTeamTouches: number;
}

export interface CareLoopMetrics {
  period: { from: string; to: string };
  byKind: Record<CareLoopKind, CareLoopKindMetrics>;
  total: CareLoopKindMetrics;
  patients: number;
}

export const getCareLoopsStatus = () => apiFetch<{ enabled: boolean }>('/api/care-loops/status');

export const getPatientDischargePlan = (patientId: string) =>
  apiFetch<{ patientId: string; timeZone: string; loops: DischargePlanLoop[] }>(`/api/care-loops/patients/${patientId}`);

export function getCareLoopMetrics(params: { from?: string; to?: string } = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => Boolean(v)) as Array<[string, string]>).toString();
  return apiFetch<CareLoopMetrics>(`/api/care-loops/metrics${qs ? `?${qs}` : ''}`);
}

export function updateCareLoop(id: string, action: 'close' | 'waive' | 'hand_back', note?: string) {
  return apiFetch<{ loop: DischargePlanLoop }>(`/api/care-loops/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ action, note }),
  });
}

export const approveCareLoopProposal = (actionId: string) =>
  apiFetch<{ action: { id: string } }>(`/api/care-loops/actions/${actionId}/approve`, { method: 'POST' });

export const declineCareLoopProposal = (actionId: string) =>
  apiFetch<{ action: { id: string } }>(`/api/care-loops/actions/${actionId}/decline`, { method: 'POST' });
