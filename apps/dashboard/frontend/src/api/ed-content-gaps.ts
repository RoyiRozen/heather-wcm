/**
 * ED knowledge bank — content gaps client (FEATURE_ED_KNOWLEDGE_BANK).
 *
 * Mirrors `apps/api/src/routes/ed-content-gaps.ts`. The server resolves the
 * caller's org scope and access (admin or ED department); the flag being off
 * answers 404, which the status probe turns into "hide the tab".
 */
import { api, apiFetch } from '../api';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';

export type ContentGapStatus = 'open' | 'answered' | 'dismissed';

export interface ContentGapExample {
  id: string;
  questionText: string;
  outcome: string;
  createdAt: string;
  gapStatus: ContentGapStatus | null;
  approvedAnswer: string | null;
  approvedBy: string | null;
}

export interface ContentGapGroup {
  condition: string;
  conditionName: string;
  count: number;
  openCount: number;
  examples: ContentGapExample[];
}

export interface ContentGapsResponse {
  groups: ContentGapGroup[];
  total: number;
  openTotal: number;
  outcomeCounts: Record<string, number>;
}

export function fetchContentGapsStatus(): Promise<{ enabled: boolean; canEdit: boolean }> {
  return apiFetch('/api/ed-knowledge/status');
}

function windowQuery(params?: { since?: string; until?: string }): string {
  const q = new URLSearchParams();
  if (params?.since) q.set('since', params.since);
  if (params?.until) q.set('until', params.until);
  const s = q.toString();
  return s ? `?${s}` : '';
}

export function fetchContentGaps(params?: { since?: string; until?: string }): Promise<ContentGapsResponse> {
  return apiFetch(`/api/ed-knowledge/content-gaps${windowQuery(params)}`);
}

export function updateContentGap(
  id: string,
  body: { gapStatus: ContentGapStatus; approvedAnswer?: string | null }
): Promise<{ gap: { id: string; gapStatus: ContentGapStatus; approvedAnswer: string | null; approvedBy: string | null } }> {
  return apiFetch(`/api/ed-knowledge/content-gaps/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

/** Fetches the de-identified CSV with auth and triggers a browser download. */
export async function downloadContentGapsCsv(params?: { since?: string; until?: string }): Promise<void> {
  const token = api.getToken();
  const response = await fetch(`${getPrimaryApiBaseUrl()}/api/ed-knowledge/content-gaps.csv${windowQuery(params)}`, {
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
  a.download = match?.[1] ?? `ed-content-gaps-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}
