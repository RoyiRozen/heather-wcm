/**
 * Judge at volume (CS8) — what the judge is finding across REAL patient calls.
 *
 * The agreement panel answers "does the judge think like Nadine?" on a handful
 * of scenario calls. This answers "what is happening across everything?" — the
 * only view that scales past what one clinician had time to listen to.
 *
 * Three things, in the order an operator needs them:
 *   1. Regressions — the dimensions getting worse, which is why anyone opens
 *      this page twice.
 *   2. Per-dimension negative share, with a sparkline per day.
 *   3. Spot-check agreement — how often a human confirmed the judge on
 *      PRODUCTION calls, which is a different (and more load-bearing) number
 *      than studio heldout agreement.
 *
 * Admin-only and read-only. When the gate is closed the panel says why rather
 * than rendering an empty chart that looks like "nothing is wrong".
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, Gauge, TrendingUp } from 'lucide-react';
import { apiFetch } from '../../api';
import { Spinner } from '../command-center/primitives';

interface DayPoint {
  day: string;
  n: number;
  negativePct: number;
  counts: Record<string, number>;
}
interface DimensionTrend {
  dimension: string;
  name: string;
  points: DayPoint[];
  total: number;
  negativePct: number;
}
interface RegressionFinding {
  dimension: string;
  name: string;
  baselineN: number;
  baselineNegativePct: number;
  recentN: number;
  recentNegativePct: number;
  deltaPct: number;
}
interface SpotCheck {
  dimension: string;
  name: string;
  n: number;
  agreementPct: number;
}
interface Gate {
  ok: boolean;
  reason?: string;
  bestKappa?: number | null;
  judgeVersion?: number;
}
interface Summary {
  gate: Gate;
  rubric: { version: number } | null;
  windowDays?: number;
  totalScored?: number;
  windowScored?: number;
  trends?: DimensionTrend[];
  regressions?: RegressionFinding[];
  spotCheck?: SpotCheck[];
}

const PILL = 'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold';

/**
 * A bar per day, height by negative share. Deliberately not a charting
 * library: it is one series and the shape is the whole message.
 */
function Sparkline({ points }: { points: DayPoint[] }) {
  if (points.length === 0) {
    return <p className="text-[13px] text-[var(--cc-ink-soft)]">No calls scored in this window.</p>;
  }
  const max = Math.max(10, ...points.map((p) => p.negativePct));
  return (
    <div className="flex h-16 items-end gap-1" role="img" aria-label="Negative share per day">
      {points.map((point) => (
        <div
          key={point.day}
          title={`${point.day}: ${point.negativePct}% negative of ${point.n} call${point.n === 1 ? '' : 's'}`}
          className="min-w-[6px] flex-1 rounded-t"
          style={{
            height: `${Math.max(3, (point.negativePct / max) * 100)}%`,
            background: point.negativePct >= 25 ? '#D2553F' : 'var(--cc-sky-deep)',
            opacity: point.n < 3 ? 0.4 : 1,
          }}
        />
      ))}
    </div>
  );
}

export default function JudgeVolumePanel() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch<Summary>('/api/judge-volume/summary?days=30')
      .then((res) => {
        if (cancelled) return;
        setSummary(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load judge volume');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) return <Spinner />;
  if (error) {
    return (
      <div className="cc-card p-5">
        <p className="text-sm text-[var(--cc-ink-soft)]">{error}</p>
      </div>
    );
  }
  if (!summary) return null;

  // The gate being shut is the normal early state. Say which gate and why —
  // an empty chart would read as "all clear".
  if (!summary.gate.ok) {
    return (
      <div className="cc-card cc-empty">
        <span
          className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
          style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
        >
          <Gauge size={20} aria-hidden />
        </span>
        <strong>The judge is not scoring real calls yet</strong>
        <p className="max-w-[64ch]">{summary.gate.reason}</p>
        <p className="max-w-[64ch] text-[13px]">
          It stays shut until the studio agreement report shows the judge actually agrees with
          the clinician on heldout calls. Scoring hundreds of real conversations with a judge
          nobody has measured produces confident numbers that mean nothing.
          {summary.gate.bestKappa != null && (
            <> Best studio kappa so far: {summary.gate.bestKappa.toFixed(2)}.</>
          )}
        </p>
      </div>
    );
  }

  const trends = (summary.trends ?? []).filter((t) => t.total > 0);

  return (
    <div className="space-y-4">
      <div className="cc-card p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <div className="cc-eyebrow mb-1">Judge at volume</div>
            <h3 className="text-[17px] font-semibold text-[var(--cc-ink)]">
              {summary.totalScored?.toLocaleString() ?? 0} real calls scored
            </h3>
          </div>
          <p className="text-[13px] text-[var(--cc-ink-soft)]">
            Judge v{summary.gate.judgeVersion} · rubric v{summary.rubric?.version} ·{' '}
            {summary.windowScored ?? 0} in the last {summary.windowDays ?? 30} days
          </p>
        </div>
        <p className="mt-3 max-w-[80ch] text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
          These are conversations no clinician listened to. The judge's verdict is an estimate
          calibrated on {summary.gate.bestKappa != null ? `κ ${summary.gate.bestKappa.toFixed(2)} ` : ''}
          agreement with the clinician on heldout scenarios. Treat a trend as a place to look,
          not as a finding on any individual call.
        </p>
      </div>

      {(summary.regressions ?? []).length > 0 && (
        <div className="cc-card p-5">
          <div className="cc-eyebrow mb-1">Getting worse</div>
          <h3 className="mb-3 text-[17px] font-semibold text-[var(--cc-ink)]">
            {summary.regressions!.length} dimension
            {summary.regressions!.length === 1 ? '' : 's'} regressed
          </h3>
          <div className="space-y-2.5">
            {summary.regressions!.map((finding) => (
              <div
                key={finding.dimension}
                className="rounded-2xl border border-[var(--cc-line)] bg-[#FBE7E0] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-[15px] text-[#B04431]">
                    <AlertTriangle size={14} className="mr-1.5 inline -mt-0.5" aria-hidden />
                    {finding.name}
                  </strong>
                  <span className={`${PILL} bg-white text-[#D2553F]`}>
                    +{finding.deltaPct} pts
                  </span>
                </div>
                <p className="mt-2 text-[13px] leading-relaxed text-[#8A3F30]">
                  {finding.baselineNegativePct}% of {finding.baselineN} calls scored negatively
                  before, {finding.recentNegativePct}% of {finding.recentN} recently.
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="cc-card p-5">
        <div className="cc-eyebrow mb-1">Per dimension</div>
        <h3 className="mb-1 text-[17px] font-semibold text-[var(--cc-ink)]">
          Share of calls scoring negatively
        </h3>
        <p className="mb-4 text-[13px] text-[var(--cc-ink-soft)]">
          One bar per day. Faded bars are days with fewer than three scored calls.
        </p>
        {trends.length === 0 ? (
          <p className="text-sm text-[var(--cc-ink-soft)]">
            No scored calls in this window yet. The sweep runs hourly.
          </p>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {trends.map((trend) => (
              <div
                key={trend.dimension}
                className="rounded-2xl border border-[var(--cc-line)] bg-[var(--cc-paper)] p-4"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <strong className="text-[15px] text-[var(--cc-ink)]">{trend.name}</strong>
                  <span className="text-[13px] text-[var(--cc-ink-soft)]">
                    <span
                      className="text-[20px] font-semibold"
                      style={{ color: trend.negativePct >= 25 ? '#D2553F' : '#4E7BA6' }}
                    >
                      {trend.negativePct}%
                    </span>{' '}
                    of {trend.total}
                  </span>
                </div>
                <div className="mt-3">
                  <Sparkline points={trend.points} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="cc-card p-5">
        <div className="cc-eyebrow mb-1">Spot checks</div>
        <h3 className="mb-1 text-[17px] font-semibold text-[var(--cc-ink)]">
          How often a clinician confirmed the judge
        </h3>
        <p className="mb-4 max-w-[78ch] text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
          Measured on production calls a human actually checked. This is the number that
          licenses everything above: studio agreement is measured on scenarios, and real calls
          are a different distribution.
        </p>
        {(summary.spotCheck ?? []).length === 0 ? (
          <p className="text-sm text-[var(--cc-ink-soft)]">
            Nobody has spot-checked a scored call yet. Until someone does, the trends above are
            unverified on real traffic.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {summary.spotCheck!.map((row) => (
              <span
                key={row.dimension}
                className={`${PILL} ${row.agreementPct >= 80 ? 'bg-[#E5F0EA] text-[#4E8C73]' : 'bg-[#F8EADB] text-[#B57A43]'}`}
                title={`${row.n} spot-checked call${row.n === 1 ? '' : 's'}`}
              >
                <TrendingUp size={13} aria-hidden />
                {row.name}: {row.agreementPct}% (n={row.n})
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
