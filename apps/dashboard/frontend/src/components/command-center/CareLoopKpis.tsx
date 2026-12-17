/**
 * Care-loop KPIs (close the loop, FEATURE_CARE_LOOPS): the headline autonomous
 * resolution rate by loop kind (a small table), plus verified closure rate,
 * patient asks per closed loop and median time to closure. Self-hiding when the
 * flag is off or no loop was identified in the period. Numbers come from
 * GET /api/care-loops/metrics — never fixtures.
 */
import { useEffect, useState } from 'react';
import { CheckCircle2, Clock, MessageCircleQuestion, Sparkles } from 'lucide-react';
import { getCareLoopMetrics, getCareLoopsStatus, type CareLoopKind, type CareLoopMetrics } from '../../api/care-loops';
import { KIND_LABEL } from '../../lib/command-center/dischargePlan';
import { KpiCard } from './primitives';

const pct = (v: number | null) => (v === null ? 'n/a' : `${v}%`);

export default function CareLoopKpis({ from, to }: { from?: string; to?: string }) {
  const [metrics, setMetrics] = useState<CareLoopMetrics | null>(null);

  useEffect(() => {
    let cancelled = false;
    getCareLoopsStatus()
      .then((s) => (s.enabled ? getCareLoopMetrics({ from, to }) : null))
      .then((m) => {
        if (!cancelled) setMetrics(m);
      })
      .catch(() => {
        if (!cancelled) setMetrics(null);
      });
    return () => {
      cancelled = true;
    };
  }, [from, to]);

  if (!metrics || metrics.total.identified === 0) return null;
  const t = metrics.total;
  const kinds = (Object.keys(metrics.byKind) as CareLoopKind[]).filter((k) => metrics.byKind[k].identified > 0);

  return (
    <section className="mt-8" aria-label="Discharge plan loops">
      <h2 className="cc-display text-xl">Discharge plan loops</h2>
      <p className="mb-3 mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
        {t.identified} loops for {metrics.patients} {metrics.patients === 1 ? 'patient' : 'patients'} · {t.careTeamTouches} care-team touches
      </p>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <KpiCard eyebrow="Resolved alone" value={pct(t.autonomousResolutionRatePct)} label={`${t.resolvedAlone}/${t.identified} closed with no care-team touch`} accent="#4E8C73" icon={<Sparkles size={17} aria-hidden />} />
        <KpiCard eyebrow="Verified closure" value={pct(t.verifiedClosureRatePct)} label={`${t.closedVerified} verified · ${t.closedReported} on the patient's word`} accent="#4E7BA6" icon={<CheckCircle2 size={17} aria-hidden />} delay={0.05} />
        <KpiCard eyebrow="Patient asks" value={t.patientAsksPerClosedLoop ?? 'n/a'} label="asks per closed loop" accent="#B57A43" icon={<MessageCircleQuestion size={17} aria-hidden />} delay={0.1} />
        <KpiCard eyebrow="Time to closure" value={t.medianHoursToClosure === null ? 'n/a' : `${t.medianHoursToClosure} h`} label="median, identified to closed" accent="var(--cc-lavender-deep)" icon={<Clock size={17} aria-hidden />} delay={0.15} />
      </div>
      <div className="cc-card mt-4 overflow-x-auto p-4">
        <table className="w-full text-sm" style={{ color: 'var(--cc-ink)' }}>
          <thead>
            <tr style={{ color: 'var(--cc-ink-soft)', textAlign: 'left' }}>
              <th className="pb-2 font-semibold">Loop kind</th>
              <th className="pb-2 font-semibold">Identified</th>
              <th className="pb-2 font-semibold">Resolved alone</th>
              <th className="pb-2 font-semibold">Handed off</th>
              <th className="pb-2 font-semibold">Open</th>
            </tr>
          </thead>
          <tbody>
            {kinds.map((k) => {
              const m = metrics.byKind[k];
              return (
                <tr key={k} style={{ borderTop: '1px solid var(--cc-line)' }}>
                  <td className="py-1.5">{KIND_LABEL[k]}</td>
                  <td className="py-1.5">{m.identified}</td>
                  <td className="py-1.5">{pct(m.autonomousResolutionRatePct)}</td>
                  <td className="py-1.5">{m.handedOff}</td>
                  <td className="py-1.5">{m.open}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
