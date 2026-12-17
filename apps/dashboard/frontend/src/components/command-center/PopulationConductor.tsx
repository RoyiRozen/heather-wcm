/**
 * Population conductor (Laura's units, Wave 7).
 *
 * Every enrolled participant in the caller's scope, bucketed on_track /
 * attention / failing from what we already track: coverage of due protocol
 * contacts, open escalations with SLA + verification state, open loops. No
 * new data — a lens over Waves 1–6. Rows link into the existing patient view.
 * Route: /clinician-dashboard/population-conductor.
 *
 * Brand rules: warm status accents (Coral / sand / sage), pill for status, no
 * colored left strokes; Poppins via cc tokens.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { Activity, AlertTriangle, CheckCircle2, ChevronRight, ListTodo, Siren, Users } from 'lucide-react';
import { apiFetch } from '../../api';
import '../../lib/command-center/tokens.css';
import { KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';

type Status = 'on_track' | 'attention' | 'failing';

interface Participant {
  patientId: string;
  displayName: string;
  protocolName: string | null;
  protocolStartDate: string | null;
  status: Status;
  reasons: string[];
  coverage: { due: number; executed: number; met: boolean };
  openLoops: number;
  openEscalations: number;
  missedSameDay: number;
  approachingSla: number;
  lastContactAt: string | null;
  escalations: Array<{ id: string; level: string; status: string; createdAt: string; actualDisposition: string | null; dispositionOutcome: string; verificationState: string }>;
}

interface PopulationView {
  period: { start: string; end: string };
  counts: { failing: number; attention: number; on_track: number; total: number };
  participants: Participant[];
}

const STATUS_META: Record<Status, { label: string; fg: string; bg: string }> = {
  failing: { label: 'Failing', fg: '#D2553F', bg: '#FBE7E0' },
  attention: { label: 'Attention', fg: '#B57A43', bg: '#F8EADB' },
  on_track: { label: 'On track', fg: '#4E8C73', bg: '#E5F0EA' },
};

function reasonLabel(reason: string): string {
  const [key, n] = reason.split(':');
  const count = n ? ` (${n})` : '';
  switch (key) {
    case 'coverage_miss':
      return `Missed protocol contact${count}`;
    case 'verification_exception':
      return `Verification exception${count}`;
    case 'missed_same_day':
      return `Missed same-day escalation${count}`;
    case 'confirmation_due':
      return `Awaiting confirmation${count}`;
    case 'approaching_sla':
      return `Escalation approaching SLA${count}`;
    default:
      return reason.replace(/_/g, ' ');
  }
}

function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export default function PopulationConductor() {
  const [view, setView] = useState<PopulationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Status | 'all'>('all');
  const [days, setDays] = useState(7);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res: PopulationView = await apiFetch(`/api/heather-activity/population?days=${days}`);
      setView(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the population view');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(
    () => (view?.participants ?? []).filter((p) => filter === 'all' || p.status === filter),
    [view, filter]
  );

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow="Population · Conductor view"
          title={
            <>
              Who needs a human today
              {view && <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500 }}> · {view.counts.total} enrolled</span>}
            </>
          }
          actions={
            <label className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
              Window
              <select
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
                className="h-10 rounded-xl border bg-white px-3 text-sm font-medium"
                style={{ color: 'var(--cc-ink)', borderColor: 'var(--cc-line-strong)' }}
              >
                <option value={7}>Last 7 days</option>
                <option value={14}>Last 14 days</option>
                <option value={30}>Last 30 days</option>
              </select>
            </label>
          }
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {loading || !view ? (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => <KpiSkeleton key={i} />)}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <KpiCard eyebrow="Failing" value={view.counts.failing} label="exception, missed same-day, or coverage miss" accent="var(--cc-red)" icon={<Siren size={16} />} onClick={() => setFilter(filter === 'failing' ? 'all' : 'failing')} />
              <KpiCard eyebrow="Attention" value={view.counts.attention} label="awaiting confirmation or approaching SLA" accent="var(--cc-amber)" icon={<AlertTriangle size={16} />} delay={0.05} onClick={() => setFilter(filter === 'attention' ? 'all' : 'attention')} />
              <KpiCard eyebrow="On track" value={view.counts.on_track} label="coverage met, nothing open" accent="var(--cc-green)" icon={<CheckCircle2 size={16} />} delay={0.1} onClick={() => setFilter(filter === 'on_track' ? 'all' : 'on_track')} />
              <KpiCard eyebrow="Enrolled" value={view.counts.total} label={filter === 'all' ? 'showing all' : `filtered: ${STATUS_META[filter].label}`} accent="var(--cc-sky-deep)" icon={<Activity size={16} />} delay={0.15} onClick={() => setFilter('all')} />
            </div>

            <div className="mt-8 mb-3 flex flex-wrap items-center gap-2" role="group" aria-label="Filter participants by status">
              {(['all', 'failing', 'attention', 'on_track'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  className="cc-chip"
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {key === 'all' ? 'All' : STATUS_META[key].label}
                  <span className="cc-mono" style={{ opacity: 0.75 }}>
                    {key === 'all' ? view.counts.total : view.counts[key]}
                  </span>
                </button>
              ))}
            </div>

            <div className="flex flex-col gap-3">
              {rows.length === 0 && (
                <div className="cc-card cc-empty">
                  <Users size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                  <strong>No participants in this bucket.</strong>
                </div>
              )}
              {rows.map((p, index) => {
                const meta = STATUS_META[p.status];
                return (
                  <motion.button
                    key={p.patientId}
                    type="button"
                    onClick={() => navigate(`/clinician-dashboard/patient/${p.patientId}`)}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.3, delay: Math.min(index * 0.02, 0.3) }}
                    className="cc-card flex w-full items-center gap-4 px-5 py-4 text-left transition-shadow hover:shadow-[var(--cc-shadow-md)]"
                  >
                    <span className="w-[92px] shrink-0 rounded-full px-3 py-1.5 text-center text-xs font-bold" style={{ background: meta.bg, color: meta.fg }}>
                      {meta.label}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="truncate text-base font-semibold" style={{ color: 'var(--cc-ink)' }}>{p.displayName}</span>
                        {p.protocolName && (
                          <span className="cc-mono text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{p.protocolName}</span>
                        )}
                      </div>
                      <div className="cc-mono mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                        <span>Contacts {p.coverage.executed}/{p.coverage.due} due</span>
                        <span className="inline-flex items-center gap-1"><ListTodo size={14} aria-hidden /> {p.openLoops} open loop{p.openLoops === 1 ? '' : 's'}</span>
                        <span className="inline-flex items-center gap-1"><Siren size={14} aria-hidden /> {p.openEscalations} open escalation{p.openEscalations === 1 ? '' : 's'}</span>
                        <span>Last contact {p.lastContactAt ? new Date(p.lastContactAt).toLocaleDateString() : 'n/a'}</span>
                      </div>
                      {p.reasons.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {p.reasons.map((r) => (
                            <span key={r} className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: meta.bg, color: meta.fg }}>
                              {reasonLabel(r)}
                            </span>
                          ))}
                        </div>
                      )}
                      {p.escalations.length > 0 && (
                        <div className="cc-mono mt-2 break-words text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                          {p.escalations
                            .slice(0, 3)
                            .map((e) => `${e.level}${e.actualDisposition ? ` → ${e.actualDisposition.replace(/_/g, ' ')}` : ''}${e.verificationState !== 'none' ? ` · ${e.verificationState.replace(/_/g, ' ')}` : ''}`)
                            .join('  |  ')}
                        </div>
                      )}
                    </div>
                    <ChevronRight size={18} className="shrink-0" style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                  </motion.button>
                );
              })}
            </div>
          </>
        )}
      </PageShell>
    </div>
  );
}
