/**
 * Heather Activity — weekly rollup page (Laura's units, Wave 6).
 *
 * The evidence pack as the care team sees it: Laura-unit KPIs for the previous
 * complete week, the coverage line, verification-loop counts and the
 * heuristic "case of the week" (editable by admins before the Monday send).
 * Read-only lens over Waves 1–5; the e-mailed version is the same rollup,
 * de-identified. Route: /clinician-dashboard/heather-activity.
 *
 * Brand rules: signature backdrop, Poppins, warm status accents, KpiCard
 * primitives — mirrors PilotMetrics.tsx.
 */
import { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, MapPinned, ShieldCheck, Sparkles, Users } from 'lucide-react';
import { apiFetch } from '../../api';
import { fetchResolutionLedgerStatus } from '../../api/resolution-ledger';
import '../../lib/command-center/tokens.css';
import { KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';
import CareLoopKpis from './CareLoopKpis';

interface LauraUnits {
  period: { start: string; end: string; days: number };
  appropriateEscalations: { labeled: number; warranted: number; appropriateEscalationRatePct: number | null; recommended: number; dispositioned: number; recommendationAccepted: number; recommendationOverridden: number };
  missedSameDayEscalations: { count: number; ofTotal: number };
  escalationsResolvedOutpatient: { actionable: number; resolvedOutpatient: number; ratePct: number | null; routedToEd: number };
  verifiedClosure: { closed: number; verified: number; verifiedClosureRatePct: number | null; medianTimeToClosureHours: number | null };
  autonomousResolution: { closed: number; autonomous: number; autonomousResolutionRatePct: number | null; careTeamTouchesAvoided: number };
  coverage: { enrolled: number; withDueContacts: number; covered: number; coveragePct: number | null; allParticipantsContacted: boolean; noContactDue: number };
  verificationLoop: { byState: Record<string, number>; confirmedRatePct: number | null };
  diagnostics: { contactAttempts: number; contactsCompleted: number; contactRatePct: number | null; protocolCompletionPct: number | null; activePatients: number };
}

interface WeeklyRollup {
  period: { start: string; end: string; label: string };
  organizationIds: string[] | null;
  lauraUnits: LauraUnits;
  coverageLine: string;
  bestCase: { escalationId: string; patientRef: string; score: number; narrative: string } | null;
  narrativeOverridden: boolean;
}

function pctText(v: number | null): string {
  return v === null ? 'n/a' : `${v}%`;
}

function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export default function HeatherActivityWeekly() {
  const [rollup, setRollup] = useState<WeeklyRollup | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [weeksBack, setWeeksBack] = useState(0);
  const [resolutionLedgerEnabled, setResolutionLedgerEnabled] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (weeksBack > 0) {
        const end = new Date();
        end.setUTCHours(0, 0, 0, 0);
        const dow = (end.getUTCDay() + 6) % 7;
        end.setUTCDate(end.getUTCDate() - dow - 7 * (weeksBack - 1));
        params.set('end', end.toISOString());
        params.set('days', '7');
      }
      const res: WeeklyRollup = await apiFetch(`/api/heather-activity/weekly${params.toString() ? `?${params}` : ''}`);
      setRollup(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the weekly rollup');
    } finally {
      setLoading(false);
    }
  }, [weeksBack]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    fetchResolutionLedgerStatus()
      .then((status) => {
        if (!cancelled) setResolutionLedgerEnabled(Boolean(status.enabled));
      })
      .catch(() => {
        if (!cancelled) setResolutionLedgerEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const u = rollup?.lauraUnits;

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow="Heather Activity · Weekly evidence"
          title={
            <>
              Heather's week
              {rollup && <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500 }}> · {rollup.period.label}</span>}
            </>
          }
          actions={
            <>
              <button type="button" onClick={() => setWeeksBack((w) => w + 1)} className="cc-btn" style={{ minHeight: 40 }}>
                <ChevronLeft size={16} aria-hidden />
                Earlier week
              </button>
              <button type="button" onClick={() => setWeeksBack((w) => Math.max(0, w - 1))} disabled={weeksBack === 0} className="cc-btn" style={{ minHeight: 40 }}>
                Later week
                <ChevronRight size={16} aria-hidden />
              </button>
            </>
          }
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {loading || !u ? (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => <KpiSkeleton key={i} />)}
          </div>
        ) : (
          <>
            <p className="cc-banner cc-banner--info mb-6 text-[15px]">
              <Users size={18} className="mt-0.5 shrink-0" aria-hidden />
              <span className="min-w-0">{rollup?.coverageLine}</span>
            </p>

            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" style={{ gridAutoRows: '1fr' }}>
              <KpiCard eyebrow="Appropriate escalations" value={pctText(u.appropriateEscalations.appropriateEscalationRatePct)} label={`${u.appropriateEscalations.warranted}/${u.appropriateEscalations.labeled} labeled warranted`} accent="var(--cc-green)" icon={<ShieldCheck size={16} />} />
              <KpiCard eyebrow="Missed same-day" value={u.missedSameDayEscalations.count} label={`of ${u.missedSameDayEscalations.ofTotal} escalations`} accent={u.missedSameDayEscalations.count > 0 ? 'var(--cc-red)' : 'var(--cc-green)'} icon={<Activity size={16} />} delay={0.05} />
              <KpiCard eyebrow="Resolved outpatient" value={pctText(u.escalationsResolvedOutpatient.ratePct)} label={`${u.escalationsResolvedOutpatient.resolvedOutpatient}/${u.escalationsResolvedOutpatient.actionable} · ED/911: ${u.escalationsResolvedOutpatient.routedToEd}`} accent="var(--cc-sky-deep)" icon={<MapPinned size={16} />} delay={0.1} />
              <KpiCard eyebrow="Coverage" value={pctText(u.coverage.coveragePct)} label={`${u.coverage.covered}/${u.coverage.withDueContacts} with contacts due`} accent="var(--cc-lavender-deep)" icon={<Users size={16} />} delay={0.15} />
              <KpiCard eyebrow="Verified closure" value={pctText(u.verifiedClosure.verifiedClosureRatePct)} label={`${u.verifiedClosure.verified}/${u.verifiedClosure.closed} · median ${u.verifiedClosure.medianTimeToClosureHours ?? 'n/a'} h`} accent="var(--cc-green)" icon={<CheckCircle2 size={16} />} delay={0.2} />
              <KpiCard eyebrow="Autonomous resolution" value={pctText(u.autonomousResolution.autonomousResolutionRatePct)} label={`${u.autonomousResolution.careTeamTouchesAvoided} care-team touches avoided`} accent="var(--cc-lavender-deep)" icon={<Sparkles size={16} />} delay={0.25} onClick={resolutionLedgerEnabled ? () => navigate('/clinician-dashboard/resolution-ledger') : undefined} />
              <KpiCard eyebrow="Verification loops" value={u.verificationLoop.byState.confirmed ?? 0} label={`${u.verificationLoop.byState.exception ?? 0} exceptions · ${u.verificationLoop.byState.confirmation_due ?? 0} awaiting`} accent="var(--cc-sky-deep)" icon={<CheckCircle2 size={16} />} delay={0.3} />
              <KpiCard eyebrow="Contact rate" value={pctText(u.diagnostics.contactRatePct)} label={`${u.diagnostics.contactsCompleted}/${u.diagnostics.contactAttempts} attempts · completion ${pctText(u.diagnostics.protocolCompletionPct)}`} accent="var(--cc-ink-soft)" icon={<Activity size={16} />} delay={0.35} />
            </div>

            {/* Close the loop: discharge-plan loop KPIs for the same week. Self-hiding. */}
            {rollup && <CareLoopKpis from={rollup.period.start} to={rollup.period.end} />}

            <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-[1.3fr_1fr]">
              <div className="cc-card p-6">
                <div className="cc-eyebrow mb-3">Case of the week{rollup?.bestCase ? ` · ${rollup.bestCase.patientRef}` : ''}</div>
                <p style={{ fontSize: 15, lineHeight: 1.65, color: 'var(--cc-ink)' }}>
                  {rollup?.bestCase?.narrative ?? 'No confirmed detect → escalate → outpatient → confirm case this week yet.'}
                </p>
                {rollup?.narrativeOverridden && (
                  <div className="mt-3 inline-flex rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: 'var(--cc-lavender-bg)', color: 'var(--cc-lavender-deep)' }}>edited by the care team</div>
                )}
              </div>
              <div className="cc-card p-6">
                <div className="cc-eyebrow mb-3">Routing this week</div>
                <div className="flex flex-col text-sm" style={{ color: 'var(--cc-ink)' }}>
                  <div className="py-2.5">
                    {u.appropriateEscalations.recommended} suggestions · {u.appropriateEscalations.dispositioned} routed by the care team
                  </div>
                  <div className="border-t py-2.5" style={{ borderColor: 'var(--cc-line)' }}>
                    {u.appropriateEscalations.recommendationAccepted} accepted · {u.appropriateEscalations.recommendationOverridden} overrode the suggestion
                  </div>
                  <div className="border-t py-2.5" style={{ borderColor: 'var(--cc-line)' }}>
                    {u.coverage.enrolled} enrolled · {u.coverage.noContactDue} with nothing due
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </PageShell>
    </div>
  );
}
