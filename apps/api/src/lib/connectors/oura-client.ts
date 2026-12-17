/**
 * Oura connector (Consumer Heather, Wave 2.2). Personal access token from
 * cloud.ouraring.com pasted by the user. v1's job is proving the connector
 * rail: validate the token (personal_info) and expose a small readiness/sleep
 * read for `get_my_connections` / a future daily check-in. Node fetch only.
 */

import type { FetchLike } from './google-client';

const OURA_BASE = 'https://api.ouraring.com/v2/usercollection';

export class OuraError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'OuraError';
  }
}

async function ouraGet<T>(path: string, token: string, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(`${OURA_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new OuraError(res.status, `Oura API ${res.status} for ${path.split('?')[0]}`);
  return (await res.json()) as T;
}

/** Validate a token by reading personal_info; returns the account id/email if any. */
export async function validateOuraToken(
  token: string,
  fetchImpl: FetchLike = fetch
): Promise<{ id?: string; email?: string }> {
  const json = await ouraGet<{ id?: string; email?: string }>('/personal_info', token, fetchImpl);
  return { id: json.id, email: json.email };
}

export interface OuraDailySummary {
  day: string;
  readinessScore: number | null;
  sleepScore: number | null;
}

/** Last N days of readiness + sleep scores (defaults to 7). */
export async function getOuraDailySummaries(
  token: string,
  opts?: { days?: number; now?: Date; fetchImpl?: FetchLike }
): Promise<OuraDailySummary[]> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const now = opts?.now ?? new Date();
  const days = opts?.days ?? 7;
  const start = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const end = now.toISOString().slice(0, 10);
  const q = `?start_date=${start}&end_date=${end}`;
  const [readiness, sleep] = await Promise.all([
    ouraGet<{ data?: Array<{ day: string; score?: number | null }> }>(`/daily_readiness${q}`, token, fetchImpl),
    ouraGet<{ data?: Array<{ day: string; score?: number | null }> }>(`/daily_sleep${q}`, token, fetchImpl),
  ]);
  const byDay = new Map<string, OuraDailySummary>();
  for (const r of readiness.data ?? []) {
    byDay.set(r.day, { day: r.day, readinessScore: r.score ?? null, sleepScore: null });
  }
  for (const s of sleep.data ?? []) {
    const existing = byDay.get(s.day) ?? { day: s.day, readinessScore: null, sleepScore: null };
    existing.sleepScore = s.score ?? null;
    byDay.set(s.day, existing);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}
