import { apiFetch } from '../api';

export type LedgerBucket =
  | 'resolved_alone'
  | 'resolved_with_patient'
  | 'handed_off'
  | 'escalated'
  | 'open';
export type LedgerKind =
  | 'escalation'
  | 'pending_item'
  | 'followup_requirement'
  | 'coverage'
  | 'teach_back'
  | 'care_loop';
export type LedgerClosedBy =
  | 'heather_autonomous'
  | 'patient'
  | 'care_team'
  | 'clinician'
  | 'unresolved';

export interface ResolutionLedgerQuery {
  days?: 7 | 30;
  patientId?: string;
  bucket?: LedgerBucket;
  kind?: LedgerKind;
  presetKey?: string;
}

export interface ResolutionLedgerRow {
  key: string;
  kind: LedgerKind;
  title: string;
  identifiedAt: string;
  closedAt?: string;
  closedBy: LedgerClosedBy;
  verification?: string;
  bucket: LedgerBucket;
  refType: string;
  refId: string;
  patient: { initials: string; shortId: string };
}

export interface ResolutionLedgerResponse {
  period: { from: string; to: string };
  totals: {
    identified: number;
    resolvedAlone: number;
    resolvedWithPatient: number;
    handedToCareTeam: number;
    escalated: {
      emergency: number;
      urgent: number;
      moderate: number;
      verified: number;
      open: number;
      total: number;
    };
    open: number;
    resolvedAloneRatePct: number | null;
  };
  rows: ResolutionLedgerRow[];
}

export function fetchResolutionLedger(
  query: ResolutionLedgerQuery = {}
): Promise<ResolutionLedgerResponse> {
  const params = new URLSearchParams();
  if (query.days) params.set('days', String(query.days));
  if (query.patientId) params.set('patientId', query.patientId);
  if (query.bucket) params.set('bucket', query.bucket);
  if (query.kind) params.set('kind', query.kind);
  if (query.presetKey?.trim()) params.set('presetKey', query.presetKey.trim());
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return apiFetch(`/api/heather-activity/resolution-ledger${suffix}`);
}

export function fetchResolutionLedgerStatus(): Promise<{ enabled: boolean }> {
  return apiFetch('/api/heather-activity/resolution-ledger/status');
}
