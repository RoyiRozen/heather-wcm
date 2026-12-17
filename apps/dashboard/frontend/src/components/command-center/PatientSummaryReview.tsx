/**
 * Visit summaries: the care-team review queue (FEATURE_PATIENT_SUMMARY), at
 * /clinician-dashboard/patient-summaries. After-call summary texts waiting for
 * a person, plus the approved, sent and not-sent ones. Org-scoped
 * server-side. Refreshes every 60 s. The shell draws the brand waves.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, MessageSquareText } from 'lucide-react';
import {
  getPatientSummaryQueue,
  type PatientSummaryView,
  type SummaryQueueFilter,
} from '../../api/patient-summaries';
import { PAGE_SUB, PAGE_TITLE, QUEUE_EMPTY } from '../../lib/command-center/patientSummaries';
import { PatientSummaryCard } from './PatientSummaryCard';
import { PageHeader, PageShell } from './primitives';
import '../../lib/command-center/tokens.css';

const FILTERS: Array<{ key: SummaryQueueFilter; title: string }> = [
  { key: 'needs_review', title: 'Needs review' },
  { key: 'ready', title: 'Approved, waiting to send' },
  { key: 'sent', title: 'Sent' },
  { key: 'closed', title: 'Everything closed' },
];

const REFRESH_MS = 60_000;

function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export default function PatientSummaryReview() {
  const [filter, setFilter] = useState<SummaryQueueFilter>('needs_review');
  const [rows, setRows] = useState<PatientSummaryView[] | null>(null);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await getPatientSummaryQueue(filter);
      setRows(res.summaries);
      setWaiting(res.waitingForReview);
      setError(null);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        setRows([]);
        setWaiting(0);
        setError(null);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load visit summaries');
    }
  }, [filter]);

  useEffect(() => {
    setRows(null);
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const replace = (updated: PatientSummaryView) => {
    setRows((prev) => (prev ? prev.map((r) => (r.id === updated.id ? updated : r)) : prev));
    void load();
  };

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader eyebrow={`${PAGE_TITLE} · Review`} title={PAGE_TITLE} sub={PAGE_SUB} />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Filter summaries">
          {FILTERS.map((f) => {
            const active = filter === f.key;
            const label = f.key === 'needs_review' && waiting ? `${f.title} (${waiting})` : f.title;
            return (
              <button
                key={f.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(f.key)}
                className="rounded-full px-3.5 py-1.5 text-sm font-semibold transition-colors"
                style={{
                  color: active ? '#fff' : 'var(--cc-ink-soft)',
                  background: active ? 'var(--cc-ink)' : 'var(--cc-card)',
                  border: `1px solid ${active ? 'var(--cc-ink)' : 'var(--cc-line-strong)'}`,
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        {rows === null ? (
          !error && (
            <div className="mt-6 flex flex-col gap-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="cc-card cc-skel" style={{ height: 160 }} aria-hidden />
              ))}
            </div>
          )
        ) : rows.length === 0 ? (
          <div className="cc-card mt-6 p-8 text-center">
            <MessageSquareText size={28} className="mx-auto" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
            <p className="mt-3" style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}>
              {QUEUE_EMPTY}
            </p>
          </div>
        ) : (
          <div className="mt-6 flex flex-col gap-3">
            {rows.map((row) => (
              <PatientSummaryCard
                key={row.id}
                summary={row}
                showPatient
                onChanged={replace}
                onOpenPatient={(id) => navigate(`/clinician-dashboard/patient/${id}#summary-texts`)}
              />
            ))}
          </div>
        )}
      </PageShell>
    </div>
  );
}
