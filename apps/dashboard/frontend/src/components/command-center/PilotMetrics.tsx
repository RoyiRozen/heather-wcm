/**
 * Pilot Metrics — the TCM-shadow "north-star table" the pilot is run to produce.
 *
 * One screen the care team reviews weekly and exports to the hospital sponsor:
 *   • Coverage funnel + overall contact rate (≥70% target)
 *   • Payer-split contact rate (Medicare / Medicaid / uninsured / commercial)
 *     with the <10pt gap that proves universal acceptance
 *   • Shadow-billing $ counter (CPT 99495/99496)
 *   • Escalation precision (RN-labeled clinically-warranted share)
 *   • Cost + human-minutes per patient ("cents not coordinators")
 *
 * Brand rules: signature backdrop + BrandWaves, Poppins, warm status accents
 * (Coral/sand/sage), no colored left strokes — reuses command-center primitives.
 */
import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Activity, AlertTriangle, DollarSign, Download, Gauge, ShieldCheck, Users } from 'lucide-react';
import { api, type PilotMetrics } from '../../api';
import '../../lib/command-center/tokens.css';
import { KpiCard, KpiSkeleton, PageHeader, PageShell, Spinner } from './primitives';
import StudyGovernancePanel from './StudyGovernancePanel';
import ShadowBillingPanel from './ShadowBillingPanel';

const PAYER_LABEL: Record<string, string> = {
  Medicare: 'Medicare',
  Medicaid: 'Medicaid',
  uninsured: 'Uninsured',
  commercial: 'Commercial',
};

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

/** Pass/fail tint vs. an exit-criteria target. Warm brand accents only. */
function targetColor(pass: boolean): { fg: string; bg: string } {
  return pass
    ? { fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)' }
    : { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' };
}

export default function PilotMetricsPage() {
  const [metrics, setMetrics] = useState<PilotMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .getPilotMetrics('demo')
      .then((m) => {
        if (active) setMetrics(m);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'Failed to load metrics');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleExport = async () => {
    setExporting(true);
    try {
      await api.downloadPilotMetricsCsv('demo');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  const t = metrics?.targets;
  const contactPass = !!metrics && !!t && metrics.funnel.overallContactRate >= t.contactRate;
  const gapPass = !!metrics && !!t && metrics.payerGapPts <= t.payerGapPts;
  const costPass = !!metrics && !!t && metrics.cost.costPerPatient <= t.costPerPatient;
  const minutesPass =
    !!metrics && !!t && metrics.cost.humanMinutesPerPatient <= t.humanMinutesPerPatient;
  const shadowPass = !!metrics && !!t && metrics.shadow.dollars >= t.shadowDollars;
  const precisionPass =
    !!metrics && !!t && metrics.escalations.precision != null
      ? metrics!.escalations.precision! >= t!.escalationPrecision
      : false;

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow="TCM-Shadow Pilot · Scoreboard"
          title={
            <>
              Pilot metrics
              {metrics && (
                <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500 }}>
                  {' '}· {metrics.funnel.enrolled} enrolled
                </span>
              )}
            </>
          }
          actions={
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting || loading}
              className="cc-btn"
              style={{ minHeight: 40, cursor: exporting ? 'wait' : undefined }}
            >
              <Download size={16} aria-hidden />
              {exporting ? 'Preparing…' : 'Export CSV for sponsor'}
            </button>
          }
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {loading ? (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <KpiSkeleton key={i} />
            ))}
          </div>
        ) : !metrics ? (
          <Spinner />
        ) : (
          <>
            {/* Headline KPIs */}
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <KpiCard
                eyebrow="Contact ≤ 2 biz days"
                value={pct(metrics.funnel.overallContactRate)}
                label={`${metrics.funnel.reached}/${metrics.funnel.attempted} reached · target ≥${pct(t!.contactRate)}`}
                accent={contactPass ? 'var(--cc-green)' : 'var(--cc-amber)'}
                icon={<Gauge size={17} />}
                delay={0.02}
              />
              <KpiCard
                eyebrow="Payer gap"
                value={`${metrics.payerGapPts.toFixed(1)} pt`}
                label={`spread across payers · target <${t!.payerGapPts}pt`}
                accent={gapPass ? 'var(--cc-green)' : 'var(--cc-amber)'}
                icon={<Users size={17} />}
                delay={0.06}
              />
              <KpiCard
                eyebrow="Shadow TCM billing"
                value={`$${metrics.shadow.dollars.toLocaleString()}`}
                label={`${metrics.shadow.episodes} episodes · target ≥$${t!.shadowDollars.toLocaleString()}`}
                accent={shadowPass ? 'var(--cc-green)' : 'var(--cc-sky-deep)'}
                icon={<DollarSign size={17} />}
                delay={0.1}
              />
              <KpiCard
                eyebrow="Escalation precision"
                value={
                  metrics.escalations.precision == null
                    ? 'n/a'
                    : pct(metrics.escalations.precision)
                }
                label={
                  metrics.escalations.labeled === 0
                    ? `${metrics.escalations.total} open · awaiting RN review`
                    : `${metrics.escalations.warranted}/${metrics.escalations.labeled} warranted · target ≥${pct(t!.escalationPrecision)}`
                }
                accent={
                  metrics.escalations.precision == null
                    ? 'var(--cc-ink-soft)'
                    : precisionPass
                      ? 'var(--cc-green)'
                      : 'var(--cc-amber)'
                }
                icon={<ShieldCheck size={17} />}
                delay={0.14}
              />
            </div>

            {/* Payer-split contact rate — the universal-acceptance table */}
            <section className="mt-8">
              <h2
                className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1"
                style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-ink)' }}
              >
                <Activity size={18} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
                Contact rate by payer
                <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500, fontSize: 13 }}>
                  · universal acceptance where humans reach ~11%
                </span>
              </h2>
              <div className="cc-card p-6">
                <div className="flex flex-col gap-4">
                  {metrics.byPayer.map((row) => {
                    const passes = row.contactRate >= t!.contactRate;
                    const c = targetColor(passes);
                    return (
                      <div key={row.payer} className="flex items-center gap-4">
                        <div
                          className="shrink-0 truncate"
                          style={{ width: 104, fontSize: 14, fontWeight: 600, color: 'var(--cc-ink-soft)' }}
                        >
                          {PAYER_LABEL[row.payer] ?? row.payer}
                        </div>
                        <div
                          className="relative h-3 min-w-0 flex-1 rounded-full"
                          style={{ background: 'var(--cc-paper-2)' }}
                        >
                          <motion.div
                            initial={{ width: 0 }}
                            animate={{ width: `${Math.min(100, row.contactRate * 100)}%` }}
                            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
                            className="h-full rounded-full"
                            style={{ background: c.fg }}
                          />
                          {/* exit-criteria target marker */}
                          <span
                            aria-hidden
                            className="absolute"
                            style={{
                              left: `${Math.min(100, t!.contactRate * 100)}%`,
                              top: -4,
                              bottom: -4,
                              width: 2,
                              borderRadius: 2,
                              background: 'var(--cc-slate)',
                              opacity: 0.55,
                            }}
                          />
                        </div>
                        <div
                          className="cc-mono shrink-0 rounded-full px-2.5 py-1 text-center"
                          style={{ width: 60, fontSize: 13, fontWeight: 700, color: c.fg, background: c.bg }}
                        >
                          {pct(row.contactRate)}
                        </div>
                        <div
                          className="cc-mono shrink-0"
                          style={{ width: 72, fontSize: 13, color: 'var(--cc-ink-soft)', textAlign: 'right' }}
                        >
                          {row.reached}/{row.attempted}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div
                  className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-1 border-t pt-4"
                  style={{ borderColor: 'var(--cc-line)', fontSize: 13, color: 'var(--cc-ink-soft)' }}
                >
                  <LegendSwatch color="var(--cc-green)" label={`At or above target (≥${pct(t!.contactRate)})`} />
                  <LegendSwatch color="var(--cc-amber)" label="Below target" />
                  <span className="inline-flex items-center gap-2">
                    <span aria-hidden style={{ width: 2, height: 14, borderRadius: 2, background: 'var(--cc-slate)', opacity: 0.55, display: 'inline-block' }} />
                    Target
                  </span>
                  <span className="ml-auto">reached / attempted</span>
                </div>
              </div>
            </section>

            {/* Cost / human-minutes — "cents not coordinators" */}
            <section className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2" style={{ gridAutoRows: '1fr' }}>
              <div className="cc-card p-6">
                <div className="cc-eyebrow mb-3">Cost per patient · 30-day arc</div>
                <div className="flex items-baseline gap-2">
                  <span
                    className="cc-display cc-mono leading-none"
                    style={{ fontSize: 36, fontWeight: 700, color: costPass ? 'var(--cc-green)' : 'var(--cc-amber)' }}
                  >
                    ${metrics.cost.costPerPatient.toFixed(2)}
                  </span>
                  <span style={{ color: 'var(--cc-ink-soft)', fontSize: 13 }}>
                    target ≤${t!.costPerPatient}
                  </span>
                </div>
                <div className="mt-3" style={{ color: 'var(--cc-ink-soft)', fontSize: 13 }}>
                  AI + telephony ${metrics.cost.telephonyAndAi.toFixed(2)} · amortized review $
                  {metrics.cost.humanCostPerPatient.toFixed(2)}
                </div>
              </div>
              <div className="cc-card p-6">
                <div className="cc-eyebrow mb-3">Human minutes per patient · month</div>
                <div className="flex items-baseline gap-2">
                  <span
                    className="cc-display cc-mono leading-none"
                    style={{ fontSize: 36, fontWeight: 700, color: minutesPass ? 'var(--cc-green)' : 'var(--cc-amber)' }}
                  >
                    {metrics.cost.humanMinutesPerPatient.toFixed(1)} min
                  </span>
                  <span style={{ color: 'var(--cc-ink-soft)', fontSize: 13 }}>
                    target ≤{t!.humanMinutesPerPatient} min
                  </span>
                </div>
                <div className="mt-3" style={{ color: 'var(--cc-ink-soft)', fontSize: 13 }}>
                  {metrics.escalations.total} escalations reviewed · two non-clinical roles per region
                </div>
              </div>
            </section>
          </>
        )}

        {/* CCM/RPM shadow billing (Brock call Jul 1 2026): monthly draft notes */}
        <ShadowBillingPanel />

        {/* Pilot P1: IRB-study weekly governance packet */}
        <StudyGovernancePanel />
      </PageShell>
    </div>
  );
}

function LegendSwatch({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span aria-hidden style={{ width: 18, height: 8, borderRadius: 99, background: color, display: 'inline-block' }} />
      {label}
    </span>
  );
}
