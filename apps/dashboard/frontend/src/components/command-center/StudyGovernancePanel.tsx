/**
 * Study Governance Panel (pilot P1) — the weekly IRB-study review packet,
 * rendered. Feeds from /api/study-metrics and reads top-to-bottom the way the
 * governance meeting runs: are patients engaged (H1) → are escalations precise
 * and answered on time (H4/H5) → are pages landing → is rating coverage on
 * pace (H2). Brand: warm status pills, Poppins, no left strokes.
 */
import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { AlertTriangle, ClipboardCheck, Clock3, PhoneCall, Radio, ScrollText } from 'lucide-react';
import { api, type StudyMetrics, type CadenceMetrics } from '../../api';
import '../../lib/command-center/tokens.css';
import { KpiCard, KpiSkeleton } from './primitives';

const LEVEL_LABEL: Record<'emergency' | 'urgent' | 'moderate', string> = {
  emergency: 'P1 · Emergency · 15 min',
  urgent: 'P2 · Urgent · 1 hr',
  moderate: 'P3 · Moderate · 12 hr',
};

/** Display-only: a 0–1 ratio as a percent with at most one decimal (0.58 * 100
 *  is 57.99999999999999 in floating point, which overflowed the tile). */
function ratioPct(ratio: number): number {
  return Math.round(ratio * 1000) / 10;
}

function pctText(value: number | null): string {
  return value == null ? 'n/a' : `${value}%`;
}

/**
 * Page delivery headline (ED pilot program, R2 P2-4). "All landed" only when no
 * page failed AND none was skipped: an ED alert nobody was paged for on purpose
 * (after hours, or no ED roster) shows as "N not paged" in sand, next to any
 * failures.
 */
function PageDeliveryValue({ failed, notPaged }: { failed: number; notPaged: number }) {
  if (failed === 0 && notPaged === 0) return <>All landed</>;
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      {failed > 0 && <span>{failed} failed</span>}
      {notPaged > 0 && (
        <span
          style={{
            background: '#F8EADB',
            color: '#B57A43',
            borderRadius: 999,
            padding: failed > 0 ? '2px 10px' : '2px 12px',
            fontSize: failed > 0 ? 14 : undefined,
            fontWeight: 600,
            whiteSpace: 'nowrap',
          }}
        >
          {notPaged} not paged
        </span>
      )}
    </span>
  );
}

export default function StudyGovernancePanel() {
  const [metrics, setMetrics] = useState<StudyMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Block 29: Cadence lens — process metrics from the ED cadence reasoner.
  const [cadence, setCadence] = useState<CadenceMetrics | null>(null);
  useEffect(() => {
    let active = true;
    api.getCadenceMetrics().then((r) => active && setCadence(r.metrics)).catch(() => active && setCadence(null));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    api
      .getStudyMetrics(7)
      .then((m) => active && setMetrics(m))
      .catch((e) => active && setError(e instanceof Error ? e.message : 'Failed to load study metrics'));
    return () => {
      active = false;
    };
  }, []);

  if (error) {
    return (
      <section className="mt-10">
        <GovernanceTitle sub="IRB 26-04030153 · weekly governance" />
        <div className="cc-banner cc-banner--warn mt-4" role="alert">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      </section>
    );
  }

  const sla = metrics?.escalations.slaByLevel;
  const reviews = metrics?.transcriptReviews;

  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="mt-10"
    >
      <GovernanceTitle sub={`IRB 26-04030153 · last ${metrics?.windowDays ?? 7} days · weekly governance packet`} />

      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {!metrics ? (
          <>
            <KpiSkeleton /> <KpiSkeleton /> <KpiSkeleton /> <KpiSkeleton />
          </>
        ) : (
          <>
            <KpiCard
              eyebrow="Engagement · H1"
              value={pctText(metrics.engagement.successRatePct)}
              label={`${metrics.engagement.contactsCompleted}/${metrics.engagement.contactAttempts} contacts completed · ${metrics.enrollment.activePatients} active patients`}
              accent="var(--cc-sky-deep)"
              icon={<PhoneCall size={16} />}
              delay={0}
            />
            <KpiCard
              eyebrow="Alert burden · H4"
              value={metrics.escalations.alertsPerPatientPerWeek ?? 'n/a'}
              label={`alerts / patient / week · ${metrics.escalations.recent} this window · ${metrics.escalations.afterHours} after-hours`}
              accent="var(--cc-amber)"
              icon={<Radio size={16} />}
              delay={0.05}
            />
            <KpiCard
              eyebrow="Page delivery"
              value={
                <PageDeliveryValue
                  failed={metrics.escalations.pageDeliveryFailed}
                  notPaged={metrics.escalations.pageDeliverySkipped ?? 0}
                />
              }
              label={`${metrics.escalations.repaged} auto re-paged · failures need direct callback${
                (metrics.escalations.pageDeliverySkipped ?? 0) > 0 ? ' · not paged: after hours or no ED roster' : ''
              }`}
              accent={
                metrics.escalations.pageDeliveryFailed > 0
                  ? 'var(--cc-red)'
                  : (metrics.escalations.pageDeliverySkipped ?? 0) > 0
                    ? 'var(--cc-amber)'
                    : 'var(--cc-green)'
              }
              icon={<Clock3 size={16} />}
              delay={0.1}
            />
            <KpiCard
              eyebrow="Rating coverage · H2"
              value={reviews ? pctText(reviews.overallHighlyAppropriatePct) : 'n/a'}
              label={`rated ≥4 overall · ${reviews?.transcriptsReviewed ?? 0} transcripts · ${reviews?.dualReviewed ?? 0} dual-reviewed (${pctText(reviews?.dualExactAgreementPct ?? null)} exact agreement)`}
              accent="var(--cc-lavender-deep)"
              icon={<ClipboardCheck size={16} />}
              delay={0.15}
            />
          </>
        )}
      </div>

      {sla && (
        <div className="cc-card mt-4 p-6">
          <div className="cc-eyebrow mb-4">Clinician response vs. study SLA · H5</div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3" style={{ gridAutoRows: '1fr' }}>
            {(['emergency', 'urgent', 'moderate'] as const).map((level) => {
              const row = sla[level];
              const pass = row.compliancePct == null || row.compliancePct >= 90;
              return (
                <div key={level} className="rounded-xl px-4 py-4" style={{ background: '#f7f8fa', border: '1px solid var(--cc-line)' }}>
                  <div className="cc-mono text-xs font-bold uppercase tracking-wider" style={{ color: 'var(--cc-ink-soft)' }}>
                    {LEVEL_LABEL[level]}
                  </div>
                  <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
                    <span className="cc-display cc-mono leading-none" style={{ fontSize: 28, fontWeight: 700, color: pass ? 'var(--cc-green)' : 'var(--cc-red)' }}>
                      {pctText(row.compliancePct)}
                    </span>
                    <span className="cc-mono" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                      {row.withinSla}/{row.total} within SLA
                    </span>
                  </div>
                  {row.unacknowledged > 0 && (
                    <div className="mt-2 inline-flex rounded-full px-2.5 py-1 text-xs font-semibold" style={{ color: 'var(--cc-red)', background: 'var(--cc-red-bg)' }}>
                      {row.unacknowledged} awaiting acknowledgment
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {cadence && (cadence.openNeeds > 0 || cadence.contactDecisions + cadence.noneDecisions > 0) && (
        <div className="cc-card mt-4 p-6">
          <div className="cc-eyebrow mb-2">Cadence · does the reasoning earn its complexity?</div>
          <p className="mb-4 text-[13px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
            PRN yield must beat anchor yield; every open need must have a decision; none-decisions are data, not silence.
          </p>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" style={{ gridAutoRows: '1fr' }}>
            {[
              { label: 'PRN yield', value: pctText(cadence.prnYield == null ? null : ratioPct(cadence.prnYield)), sub: `${cadence.prnActionable}/${cadence.prnContacts} PRN contacts actionable`, good: cadence.prnEarnsItsKeep !== false },
              { label: 'Anchor yield', value: pctText(cadence.anchorYield == null ? null : ratioPct(cadence.anchorYield)), sub: `${cadence.anchorActionable}/${cadence.anchorContacts} anchor contacts actionable`, good: true },
              { label: 'Orphaned needs', value: String(cadence.orphanedNeeds), sub: `${pctText(cadence.orphanedNeedRate == null ? null : ratioPct(cadence.orphanedNeedRate))} of ${cadence.openNeeds} open needs lack a decision`, good: cadence.orphanedNeeds === 0 },
              { label: 'Decisions', value: `${cadence.contactDecisions} / ${cadence.noneDecisions}`, sub: `contact / none-until-anchor · ${cadence.reviewed} reviewed · burden ${cadence.contactsPerPatient ?? 'n/a'} contacts/patient`, good: true },
            ].map((k) => (
              <div key={k.label} className="rounded-xl px-4 py-4" style={{ background: '#f7f8fa', border: '1px solid var(--cc-line)' }}>
                <div className="cc-mono text-xs font-bold uppercase tracking-wider" style={{ color: 'var(--cc-ink-soft)' }}>{k.label}</div>
                <div className="cc-display cc-mono mt-2 leading-none" style={{ fontSize: 28, fontWeight: 700, color: k.good ? 'var(--cc-green)' : 'var(--cc-red)' }}>{k.value}</div>
                <div className="mt-2" style={{ fontSize: 13, lineHeight: 1.45, color: 'var(--cc-ink-soft)' }}>{k.sub}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </motion.section>
  );
}

function GovernanceTitle({ sub }: { sub: string }) {
  return (
    <h2
      className="flex flex-wrap items-center gap-x-2 gap-y-1"
      style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-ink)' }}
    >
      <ScrollText size={18} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
      Study governance
      <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500, fontSize: 13 }}>· {sub}</span>
    </h2>
  );
}
