/**
 * The shadow comparison, as numbers: for the same words, what today's logic
 * decided and what the new decision would have done. Pure; ids and counts only.
 */
export interface ShadowRowLike {
  step: string;
  todayTier: string | null;
  tier: string | null;
  destination: string | null;
  careTeam: string | null;
  decidedBy: string | null;
  proposalStatus: string;
  latencyMs: number | null;
}

const RANK: Record<string, number> = { GREEN: 0, UNCLEAR: 0, YELLOW: 1, RED: 2 };

export interface ShadowSummary {
  rows: number;
  /** Rows where today's logic had decided a tier, so the two can be compared. */
  compared: number;
  agree: number;
  /** Today was more urgent than the new decision (the over-escalation the build is after). */
  newLower: number;
  /** The new decision was more urgent than today (look at every one of these). */
  newHigher: number;
  today911: number;
  new911: number;
  /** Today said 9-1-1 and the new decision did not. */
  today911NewNot: number;
  /** The new decision said 9-1-1 and today did not. */
  new911TodayNot: number;
  byDestination: Record<string, number>;
  byDecidedBy: Record<string, number>;
  proposalFailures: number;
  medianLatencyMs: number | null;
}

export function summarizeShadow(rows: ReadonlyArray<ShadowRowLike>): ShadowSummary {
  const summary: ShadowSummary = {
    rows: rows.length,
    compared: 0,
    agree: 0,
    newLower: 0,
    newHigher: 0,
    today911: 0,
    new911: 0,
    today911NewNot: 0,
    new911TodayNot: 0,
    byDestination: {},
    byDecidedBy: {},
    proposalFailures: 0,
    medianLatencyMs: null,
  };
  const latencies: number[] = [];
  for (const row of rows) {
    if (row.destination) summary.byDestination[row.destination] = (summary.byDestination[row.destination] ?? 0) + 1;
    if (row.decidedBy) summary.byDecidedBy[row.decidedBy] = (summary.byDecidedBy[row.decidedBy] ?? 0) + 1;
    if (!['ok', 'not_needed'].includes(row.proposalStatus)) summary.proposalFailures += 1;
    if (typeof row.latencyMs === 'number') latencies.push(row.latencyMs);
    if (row.todayTier === 'RED') summary.today911 += 1;
    if (row.tier === 'RED') summary.new911 += 1;
    if (!row.todayTier || !row.tier || !(row.todayTier in RANK) || !(row.tier in RANK)) continue;
    summary.compared += 1;
    const delta = RANK[row.tier] - RANK[row.todayTier];
    if (delta === 0) summary.agree += 1;
    else if (delta < 0) summary.newLower += 1;
    else summary.newHigher += 1;
    if (row.todayTier === 'RED' && row.tier !== 'RED') summary.today911NewNot += 1;
    if (row.tier === 'RED' && row.todayTier !== 'RED') summary.new911TodayNot += 1;
  }
  if (latencies.length) {
    latencies.sort((a, b) => a - b);
    summary.medianLatencyMs = latencies[Math.floor(latencies.length / 2)];
  }
  return summary;
}
