/**
 * Pathway Ops scoreboard client — mirrors
 * `apps/api/src/metrics/pathway-scoreboard.ts` (`computePathwayScoreboard`)
 * and `GET /api/heather-activity/pathway-scoreboard` (+ `/status`). The
 * server resolves the caller's own org scope; `presetKey` and `week` are
 * the only optional filters a caller can pass.
 */
import { apiFetch } from '../api';

export interface PathwayScoreboardTiles {
  contactedWithin24h: { num: number; den: number; pct: number | null };
  resolvedZeroTouch: { num: number; den: number; pct: number | null };
  escalations: {
    emergency: number;
    urgent: number;
    moderate: number;
    precisionPct: number | null;
    reviewed: number;
  };
  followUpKept: { num: number; den: number; pct: number | null };
  minutesSaved: { minutes: number; estimated: true; unreviewedKindsIgnored: string[] };
}

export type PathwayScoreboardDefinitions = Record<
  'contactedWithin24h' | 'resolvedZeroTouch' | 'escalations' | 'followUpKept' | 'minutesSaved',
  string
>;

export interface PathwayScoreboardResponse {
  header: { patientsOnPathway: number; needHumanToday: number };
  tiles: PathwayScoreboardTiles;
  definitions: PathwayScoreboardDefinitions;
}

export function fetchPathwayScoreboardStatus(): Promise<{ enabled: boolean }> {
  return apiFetch('/api/heather-activity/pathway-scoreboard/status');
}

export function fetchPathwayScoreboard(query: {
  presetKey?: string;
  week?: string;
} = {}): Promise<PathwayScoreboardResponse> {
  const params = new URLSearchParams();
  if (query.presetKey?.trim()) params.set('presetKey', query.presetKey.trim());
  if (query.week?.trim()) params.set('week', query.week.trim());
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return apiFetch(`/api/heather-activity/pathway-scoreboard${suffix}`);
}
