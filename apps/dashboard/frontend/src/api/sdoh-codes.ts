/**
 * SDOH code bank client (FEATURE_SDOH_CODE_CAPTURE).
 *
 * Mirrors `apps/api/src/routes/sdoh-codes.ts` and the view shape in
 * `apps/api/src/lib/sdoh-code-bank-view.ts`. The server resolves the caller's
 * org scope, so no organizationId is sent from the client.
 */
import { api, apiFetch } from '../api';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';

export type SdohCaptureStatus = 'suggested' | 'accepted' | 'dismissed' | 'retracted';

export interface SdohEvidence {
  transcriptId: string;
  turnIndex: number;
  quote: string;
  channel: string;
  dateOfService: string;
}

export interface SdohCheck {
  id: string;
  outcome: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface SdohCaptureView {
  id: string;
  patientId: string;
  patientName: string;
  code: string;
  title: string;
  domain: string;
  summary: string;
  status: SdohCaptureStatus;
  confidence: number;
  rationale: string | null;
  channel: string;
  dateOfService: string;
  lastSeen: string;
  mentions: number;
  evidence: SdohEvidence[];
  checks: SdohCheck[];
  warnings: string[];
  pairingNote: string | null;
  codeSetRelease: string;
  catalogVersion: string;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  documentation: string;
}

export interface SdohBoard {
  summary: {
    suggested: number;
    accepted: number;
    dismissed: number;
    patientsWithSuggestions: number;
    byDomain: Record<string, number>;
  };
  captures: SdohCaptureView[];
  lookbackDays: number;
  catalog: { version: string; status: string; codeSet: { name: string; release: string; effectiveFrom: string; effectiveTo: string } };
}

export interface SdohRule {
  id: string;
  source: string;
  paraphrase: string;
  howApplied: string;
  reviewedBy: string | null;
}

export const getSdohStatus = () => apiFetch<{ enabled: boolean }>('/api/sdoh-codes/status');
export const getSdohBoard = () => apiFetch<SdohBoard>('/api/sdoh-codes');
export const getSdohRules = () => apiFetch<{ rules: { version: string; rules: SdohRule[] } }>('/api/sdoh-codes/catalog');
export const getPatientSdoh = (patientId: string) =>
  apiFetch<{ captures: SdohCaptureView[]; acceptedBundle: string }>(`/api/sdoh-codes/patients/${patientId}`);

export function reviewSdohCapture(id: string, decision: 'accept' | 'dismiss' | 'retract', note?: string) {
  return apiFetch<{ capture: SdohCaptureView }>(`/api/sdoh-codes/${id}/review`, {
    method: 'PATCH',
    body: JSON.stringify({ decision, note }),
  });
}

/** Fetches the CSV with auth and triggers a browser download. */
export async function downloadSdohCsv(): Promise<void> {
  const token = api.getToken();
  const response = await fetch(`${getPrimaryApiBaseUrl()}/api/sdoh-codes/export.csv`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error(`Export failed (${response.status})`);
  }
  const blob = await response.blob();
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sdoh-code-bank-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

export const SDOH_DOMAIN_LABELS: Record<string, string> = {
  housing: 'Housing',
  housing_quality: 'Housing conditions',
  food: 'Food',
  transportation: 'Transportation',
  financial: 'Financial strain',
  healthcare_access: 'Access to care',
  medication_access: 'Medication cost',
  medication_adherence: 'Medication use',
  social_support: 'Support at home',
  literacy: 'Literacy',
  employment: 'Employment',
};
