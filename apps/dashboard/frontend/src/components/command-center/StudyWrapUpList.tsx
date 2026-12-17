/**
 * Study wrap-up (ED pilot program 2026-10-16, PLAN 6.6.10, D14).
 *
 * After Heather's Day 7 call completes, or the patient misses it twice, an RA
 * calls the patient for the final survey and then emails the gift card link.
 * Each row is one open task; "Mark done" closes it (the existing pending-item
 * complete route). No amounts on this page. Brand rules: Poppins, warm accents,
 * no colored left strokes on rows.
 */
import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardCheck } from 'lucide-react';
import { apiFetch, completePendingItem } from '../../api';
import { PageHeader, PageShell } from './primitives';
import '../../lib/command-center/tokens.css';

interface StudyWrapUpItem {
  id: string;
  patientId: string;
  patientName: string;
  description: string;
  status: string;
  createdAt: string;
  dueDate: string | null;
}

function formatDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function StudyWrapUpList() {
  const [items, setItems] = useState<StudyWrapUpItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{ items?: StudyWrapUpItem[] }>('/api/study-wrap-up');
      setItems(res.items ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the study wrap-up list');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const markDone = async (id: string) => {
    setBusyId(id);
    try {
      await completePendingItem(id);
      setItems((current) => (current ?? []).filter((i) => i.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark it done');
    } finally {
      setBusyId(null);
    }
  };

  const openPatient = (patientId: string) => {
    window.history.pushState({}, '', `/clinician-dashboard/patient/${patientId}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  return (
    <PageShell narrow>
      <PageHeader
        eyebrow="ED study · Day 7"
        title="Study wrap-up"
        sub="After Heather's Day 7 call, call the patient for the final survey, then email the gift card link. Mark each one done when both are finished."
      />

      {error && (
        <div className="cc-banner cc-banner--warn mb-4" role="alert">
          {error}
        </div>
      )}

      <section className="cc-card overflow-hidden" aria-label="Study wrap-up tasks">
        {items === null ? (
          <p className="p-5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
            Loading...
          </p>
        ) : items.length === 0 ? (
          <div className="flex items-center gap-3 p-5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
            <CheckCircle2 size={18} style={{ color: '#4E8C73' }} aria-hidden />
            No study wrap-up calls are waiting.
          </div>
        ) : (
          <ul>
            {items.map((item, idx) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
                style={{ borderTop: idx === 0 ? undefined : '1px solid var(--cc-line)' }}
              >
                <div className="flex min-w-0 items-start gap-3">
                  <span
                    aria-hidden
                    style={{ display: 'inline-flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center', width: 34, height: 34, borderRadius: 10, background: '#F8EADB', color: '#B57A43' }}
                  >
                    <ClipboardCheck size={16} />
                  </span>
                  <div className="min-w-0">
                    <button
                      type="button"
                      onClick={() => openPatient(item.patientId)}
                      className="text-left text-[15px] font-semibold hover:underline"
                      style={{ color: 'var(--cc-slate)' }}
                    >
                      {item.patientName}
                    </button>
                    <p className="text-[14px]" style={{ color: 'var(--cc-ink)' }}>
                      {item.description}
                    </p>
                    <p className="text-[12.5px]" style={{ color: 'var(--cc-ink-soft)' }}>
                      Added {formatDay(item.createdAt)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="cc-btn"
                  onClick={() => markDone(item.id)}
                  disabled={busyId === item.id}
                >
                  {busyId === item.id ? 'Saving...' : 'Mark done'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </PageShell>
  );
}
