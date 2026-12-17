/**
 * Judge-at-volume metrics (CS8) — pure.
 *
 * Three questions, and the module exists to keep them from being conflated:
 *
 *  1. WHAT IS THE JUDGE SEEING? Per-dimension verdict distribution over real
 *     calls, bucketed by day. This is the trend line.
 *  2. IS THE TREND A REGRESSION? A window compared against a baseline window,
 *     on the NEGATIVE share only — "more calls are scoring badly" is the
 *     claim, and it must clear both an absolute floor and a minimum sample
 *     before it is allowed to page anyone.
 *  3. IS THE JUDGE EVEN RIGHT HERE? Spot-check agreement between the judge and
 *     a clinician on production rows. Studio heldout agreement measures the
 *     judge on SCENARIOS; production calls are a different distribution and
 *     deserve their own number.
 *
 * Nothing here reads a clock, a database or an env var, so every threshold is
 * testable and every number is reproducible from its inputs.
 */
import type { RubricDimension } from '../../../../packages/storage/src/schema';

export interface ScoreRow {
  transcriptId: string;
  createdAt: Date;
  verdicts: Record<string, string>;
  reviewStatus?: string;
  reviewerVerdicts?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// (a) Trend — verdict distribution per dimension per day.
// ---------------------------------------------------------------------------

export interface DimensionDayPoint {
  day: string;
  n: number;
  /** Share of calls scoring a NEGATIVE verdict, 0–100, one decimal. */
  negativePct: number;
  counts: Record<string, number>;
}

export interface DimensionTrend {
  dimension: string;
  name: string;
  points: DimensionDayPoint[];
  total: number;
  negativePct: number;
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Negative-polarity verdict values per dimension, from the rubric itself. The
 * rubric is the only place that knows "over_escalated" is bad and "correct" is
 * not; hardcoding that list here would silently rot on a rubric v1.
 */
export function negativeValuesByDimension(
  dimensions: RubricDimension[]
): Map<string, Set<string>> {
  return new Map(
    dimensions.map((dimension) => [
      dimension.key,
      new Set(
        dimension.verdicts.filter((v) => v.polarity === 'negative').map((v) => v.value)
      ),
    ])
  );
}

export function buildDimensionTrends(input: {
  rows: ScoreRow[];
  dimensions: RubricDimension[];
}): DimensionTrend[] {
  const negativeByDimension = negativeValuesByDimension(input.dimensions);

  return input.dimensions.map((dimension) => {
    const negatives = negativeByDimension.get(dimension.key) ?? new Set<string>();
    const byDay = new Map<string, { counts: Record<string, number>; n: number; bad: number }>();
    let total = 0;
    let totalBad = 0;

    for (const row of input.rows) {
      const verdict = row.verdicts?.[dimension.key];
      if (!verdict) continue; // a dimension the judge did not score is not a zero
      const key = dayKey(row.createdAt);
      if (!byDay.has(key)) byDay.set(key, { counts: {}, n: 0, bad: 0 });
      const bucket = byDay.get(key)!;
      bucket.counts[verdict] = (bucket.counts[verdict] ?? 0) + 1;
      bucket.n += 1;
      total += 1;
      if (negatives.has(verdict)) {
        bucket.bad += 1;
        totalBad += 1;
      }
    }

    const points = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, bucket]) => ({
        day,
        n: bucket.n,
        negativePct: round1((bucket.bad / bucket.n) * 100),
        counts: bucket.counts,
      }));

    return {
      dimension: dimension.key,
      name: dimension.name,
      points,
      total,
      negativePct: total === 0 ? 0 : round1((totalBad / total) * 100),
    };
  });
}

// ---------------------------------------------------------------------------
// (b) Regression detection — what is allowed to page a human.
// ---------------------------------------------------------------------------

export interface RegressionThresholds {
  /** Minimum calls in EACH window before a comparison is allowed to fire. */
  minSample: number;
  /** Percentage-point rise in the negative share that counts as a regression. */
  minDeltaPct: number;
  /** The recent window must also be at least this bad in absolute terms. */
  minNegativePct: number;
}

export const DEFAULT_REGRESSION_THRESHOLDS: RegressionThresholds = {
  minSample: 20,
  minDeltaPct: 15,
  minNegativePct: 25,
};

export interface RegressionFinding {
  dimension: string;
  name: string;
  baselineN: number;
  baselineNegativePct: number;
  recentN: number;
  recentNegativePct: number;
  deltaPct: number;
}

/**
 * Compare a recent window against a baseline window, per dimension.
 *
 * THREE gates, all of which must pass, because this is wired to a page:
 *   - both windows carry `minSample` calls (a 3-call window swings wildly);
 *   - the rise clears `minDeltaPct` percentage points;
 *   - the recent window is at least `minNegativePct` bad on its own — a jump
 *     from 1% to 12% is a big multiple of nearly nothing.
 *
 * Deliberately one-sided: an IMPROVEMENT is never a finding. Something getting
 * better is not an incident, and paging on it would train people to ignore
 * the alert.
 */
export function detectRegressions(input: {
  baseline: ScoreRow[];
  recent: ScoreRow[];
  dimensions: RubricDimension[];
  thresholds?: RegressionThresholds;
}): RegressionFinding[] {
  const thresholds = input.thresholds ?? DEFAULT_REGRESSION_THRESHOLDS;
  const negativeByDimension = negativeValuesByDimension(input.dimensions);
  const findings: RegressionFinding[] = [];

  for (const dimension of input.dimensions) {
    const negatives = negativeByDimension.get(dimension.key) ?? new Set<string>();
    if (negatives.size === 0) continue; // nothing on this scale counts as bad

    const share = (rows: ScoreRow[]): { n: number; pct: number } => {
      const scored = rows
        .map((row) => row.verdicts?.[dimension.key])
        .filter((verdict): verdict is string => !!verdict);
      if (scored.length === 0) return { n: 0, pct: 0 };
      const bad = scored.filter((verdict) => negatives.has(verdict)).length;
      return { n: scored.length, pct: (bad / scored.length) * 100 };
    };

    const baseline = share(input.baseline);
    const recent = share(input.recent);

    if (baseline.n < thresholds.minSample || recent.n < thresholds.minSample) continue;
    if (recent.pct < thresholds.minNegativePct) continue;
    const delta = recent.pct - baseline.pct;
    if (delta < thresholds.minDeltaPct) continue;

    findings.push({
      dimension: dimension.key,
      name: dimension.name,
      baselineN: baseline.n,
      baselineNegativePct: round1(baseline.pct),
      recentN: recent.n,
      recentNegativePct: round1(recent.pct),
      deltaPct: round1(delta),
    });
  }

  return findings.sort((a, b) => b.deltaPct - a.deltaPct);
}

// ---------------------------------------------------------------------------
// (c) Spot-check agreement — the judge's licence to run unattended.
// ---------------------------------------------------------------------------

export interface SpotCheckAgreement {
  dimension: string;
  name: string;
  n: number;
  agreementPct: number;
}

/**
 * Agreement between the judge and a clinician on rows a human actually
 * checked, per dimension.
 *
 * `confirmed` with no reviewer verdict for a dimension = the human agreed.
 * `overridden` carries the human's verdict per dimension; only dimensions they
 * actually changed appear there, so an overridden row still agrees on the
 * dimensions it does not mention. `dismissed` rows are excluded — they mean
 * "this call should not have been scored", not "the judge was wrong".
 */
export function buildSpotCheckAgreement(input: {
  rows: ScoreRow[];
  dimensions: RubricDimension[];
}): SpotCheckAgreement[] {
  const reviewed = input.rows.filter(
    (row) => row.reviewStatus === 'confirmed' || row.reviewStatus === 'overridden'
  );

  return input.dimensions
    .map((dimension) => {
      let n = 0;
      let agree = 0;
      for (const row of reviewed) {
        const judge = row.verdicts?.[dimension.key];
        if (!judge) continue;
        const human = row.reviewerVerdicts?.[dimension.key] ?? judge;
        n += 1;
        if (human === judge) agree += 1;
      }
      return {
        dimension: dimension.key,
        name: dimension.name,
        n,
        agreementPct: n === 0 ? 0 : round1((agree / n) * 100),
      };
    })
    .filter((row) => row.n > 0);
}
