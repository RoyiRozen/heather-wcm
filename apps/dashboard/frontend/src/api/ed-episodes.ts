/**
 * ED episode record client (FEATURE_ED_EPISODE_TRACKING).
 *
 * Mirrors `apps/api/src/routes/ed-episodes.ts`. The server resolves the
 * caller's org scope and access (admin or ED department); the flag being off
 * answers 404, which the status probe turns into "hide the tab" and the
 * patient panel turns into "render nothing".
 */
import { api, apiFetch } from '../api';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';

export type ClosureStatus = 'pending_review' | 'approved' | 'returned';
export type TopicScore = 0 | 1 | 2 | 3;

export interface ClosureNote {
  reason?: 'resolved' | 'window_complete';
  summary?: string;
  contacts?: { total: number; reached: number; byChannel: Record<string, number> };
  questions?: Array<{ question: string; answeredFrom: string }>;
  finalSymptomStatus?: string;
  gapProfile?: Array<{ topic: string; preScore: number | null; effectiveScore: number | null }>;
  followUps?: Array<{ type: string; specialty?: string | null; status: string }>;
  escalations?: Array<{ level: string; status: string }>;
  reviewChecklist?: string[];
}

export interface ClosureItem {
  id: string;
  patientId: string;
  patientName: string;
  reason: string;
  status: ClosureStatus;
  createdAt: string;
  reviewedAt: string | null;
  reviewerNote: string | null;
  summary: string | null;
  reviewChecklist: string[];
  note: ClosureNote;
}

export interface CadencePlan {
  next: { day: number; channel: 'call' | 'sms'; purpose: string; timeHint: string | null } | null;
  close: { reason: 'resolved' | 'window_complete'; tellPatient: string } | null;
  closeBlockedBy: string[];
  triggers: Array<{ kind: string; day?: number; prompt: string; optIn?: boolean }>;
  basis: string[];
}

export interface TeachBackAttemptView {
  id: string;
  stage: 'baseline' | 'reassessment' | 'retention';
  score: TopicScore | null;
  clinicianScore: TopicScore | null;
  clinicianNote: string | null;
  clinicianScoredBy: string | null;
  patientWords: string | null;
  createdAt: string;
}

export interface TeachBackTopicView {
  topic: string;
  label: string;
  preScore: TopicScore | null;
  finalScore: TopicScore | null;
  effectiveScore: TopicScore | null;
  isGap: boolean;
  attempts: TeachBackAttemptView[];
}

export interface EpisodeFollowUp {
  id: string;
  requirementType: string;
  specialty: string | null;
  status: string;
  dueBy: string | null;
  location: string | null;
  phone: string | null;
  lastCheckedAt: string | null;
}

export interface PatientEpisode {
  patientId: string;
  episodeKey: string | null;
  dischargeAt: string | null;
  today: number;
  plan: CadencePlan;
  contacts: Array<{ day: number; channel: 'call' | 'sms'; reached: boolean; trend?: string | null; tier?: string | null }>;
  note: ClosureNote | null;
  teachBack: { topics: TeachBackTopicView[]; gaps: Array<{ topic: string; label: string }> };
  followUps: EpisodeFollowUp[];
}

export function fetchEpisodesStatus(): Promise<{ enabled: boolean; canExport: boolean }> {
  return apiFetch('/api/ed-episodes/status');
}

export function fetchClosures(status: ClosureStatus): Promise<{ status: ClosureStatus; closures: ClosureItem[] }> {
  return apiFetch(`/api/ed-episodes/closures?status=${encodeURIComponent(status)}`);
}

export function reviewClosure(
  id: string,
  decision: 'approve' | 'return',
  reviewerNote?: string
): Promise<{ closure: { id: string; status: ClosureStatus } }> {
  return apiFetch(`/api/ed-episodes/closures/${encodeURIComponent(id)}/${decision}`, {
    method: 'POST',
    body: JSON.stringify(reviewerNote ? { reviewerNote } : {}),
  });
}

export function fetchPatientEpisode(patientId: string): Promise<PatientEpisode> {
  return apiFetch(`/api/ed-episodes/patients/${encodeURIComponent(patientId)}`);
}

export function setClinicianScore(
  attemptId: string,
  body: { score: TopicScore; note?: string }
): Promise<{ attempt: { id: string; score: TopicScore | null; clinicianScore: TopicScore | null } }> {
  return apiFetch(`/api/ed-episodes/teach-back/attempts/${encodeURIComponent(attemptId)}/clinician-score`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

/** Admin-only study export: internal patient ids, no names. */
export async function downloadFollowUpsCsv(params?: { since?: string }): Promise<void> {
  const token = api.getToken();
  const q = params?.since ? `?since=${encodeURIComponent(params.since)}` : '';
  const response = await fetch(`${getPrimaryApiBaseUrl()}/api/ed-episodes/followups.csv${q}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error(`Export failed (${response.status})`);
  }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  const blob = await response.blob();
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = match?.[1] ?? `ed-followups-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}
