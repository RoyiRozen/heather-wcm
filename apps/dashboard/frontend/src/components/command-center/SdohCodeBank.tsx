/**
 * SDOH code bank — care-team page (FEATURE_SDOH_CODE_CAPTURE).
 *
 * Patients mention the things that get in the way of their care during routine
 * check-ins: no ride, a shut-off notice, pills stretched until payday. After
 * each call or text thread a reasoning pass matches what the patient said to a
 * closed list of ICD-10-CM Z-codes, checks each one against the coding rules,
 * and puts it here as a suggestion with ready-to-paste documentation. Nothing
 * is final until someone on the care team accepts it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BookOpenCheck, ChevronRight, ClipboardList, Download, FileCheck2, Users } from 'lucide-react';
import {
  downloadSdohCsv,
  getSdohBoard,
  getSdohRules,
  type SdohBoard,
  type SdohCaptureView,
  type SdohRule,
} from '../../api/sdoh-codes';
import { SdohCaptureCard } from './SdohCaptureCard';
import { ActionButton, KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';
import '../../lib/command-center/tokens.css';

type FilterKey = 'suggested' | 'accepted' | 'dismissed' | 'all';

const FILTERS: Array<{ key: FilterKey; title: string }> = [
  { key: 'suggested', title: 'Needs review' },
  { key: 'accepted', title: 'Accepted' },
  { key: 'dismissed', title: 'Dismissed' },
  { key: 'all', title: 'All' },
];

/** The app routes on pathname + popstate (no router). */
function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function usDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return y && m && d ? `${Number(m)}/${Number(d)}/${y}` : iso;
}

export default function SdohCodeBank() {
  const [board, setBoard] = useState<SdohBoard | null>(null);
  const [rules, setRules] = useState<SdohRule[] | null>(null);
  const [showRules, setShowRules] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>('suggested');

  const load = useCallback(async () => {
    try {
      setBoard(await getSdohBoard());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the SDOH code bank');
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (!showRules || rules) return;
    getSdohRules()
      .then((res) => setRules(res.rules.rules))
      .catch(() => setRules([]));
  }, [showRules, rules]);

  const visible = useMemo(() => {
    const list = board?.captures ?? [];
    const filtered =
      filter === 'all'
        ? list
        : filter === 'dismissed'
          ? list.filter((c) => c.status === 'dismissed' || c.status === 'retracted')
          : list.filter((c) => c.status === filter);
    return [...filtered].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.patientName.localeCompare(b.patientName));
  }, [board, filter]);

  const replace = (updated: SdohCaptureView) => {
    setBoard((prev) => (prev ? { ...prev, captures: prev.captures.map((c) => (c.id === updated.id ? updated : c)) } : prev));
    void load();
  };

  const summary = board?.summary;
  const codeSet = board?.catalog.codeSet;
  const today = new Date().toISOString().slice(0, 10);
  const codeSetExpired = codeSet ? today > codeSet.effectiveTo : false;

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow="SDOH code bank · Suggestions for review"
          title="What patients told Heather, ready to document"
          sub="When a patient mentions something that gets in the way of their care, it lands here as a suggested ICD-10-CM Z-code with their own words and documentation you can paste into the chart. Nothing counts until you accept it."
          actions={
            <ActionButton onClick={() => void downloadSdohCsv().catch((err) => setError(err instanceof Error ? err.message : 'Export failed'))}>
              <Download size={16} aria-hidden /> Export CSV
            </ActionButton>
          }
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {board && (board.catalog.status !== 'final' || codeSetExpired) && (
          <div className="cc-card mb-6 flex gap-3 p-4" style={{ background: 'var(--cc-amber-bg)', borderColor: 'transparent' }}>
            <AlertTriangle size={18} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-amber)' }} aria-hidden />
            <p style={{ fontSize: 14, lineHeight: 1.5, color: 'var(--cc-ink)', margin: 0 }}>
              {board.catalog.status !== 'final' && 'The code list is a draft that a certified coder has not signed yet. '}
              {codeSet &&
                (codeSetExpired
                  ? `Codes were verified against ${codeSet.name} ${codeSet.release}, which ended ${usDate(codeSet.effectiveTo)}. Suggestions dated after that are flagged until the list is re-verified.`
                  : `Codes are verified against ${codeSet.name} ${codeSet.release} (through ${usDate(codeSet.effectiveTo)}).`)}
            </p>
          </div>
        )}

        {!board || !summary ? (
          !error && (
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <KpiSkeleton key={i} />
              ))}
            </div>
          )
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <KpiCard
                eyebrow="Needs review"
                value={summary.suggested}
                label="Suggested codes waiting for you"
                accent="#B57A43"
                icon={<ClipboardList size={17} aria-hidden />}
                onClick={() => setFilter('suggested')}
              />
              <KpiCard
                eyebrow="Patients"
                value={summary.patientsWithSuggestions}
                label="With a suggestion to review"
                accent="#4E7BA6"
                icon={<Users size={17} aria-hidden />}
                delay={0.05}
                onClick={() => setFilter('suggested')}
              />
              <KpiCard
                eyebrow={`Accepted · ${board.lookbackDays} days`}
                value={summary.accepted}
                label="Reviewed and documented"
                accent="#4E8C73"
                icon={<FileCheck2 size={17} aria-hidden />}
                delay={0.1}
                onClick={() => setFilter('accepted')}
              />
              <KpiCard
                eyebrow={`Dismissed · ${board.lookbackDays} days`}
                value={summary.dismissed}
                label="Did not apply"
                accent="#6B7280"
                icon={<BookOpenCheck size={17} aria-hidden />}
                delay={0.15}
                onClick={() => setFilter('dismissed')}
              />
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-2" role="tablist" aria-label="Filter codes">
              {FILTERS.map((f) => {
                const active = filter === f.key;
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
                    {f.title}
                  </button>
                );
              })}
            </div>

            {visible.length === 0 ? (
              <div className="cc-card mt-6 p-8 text-center">
                <ClipboardList size={28} className="mx-auto" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
                <p className="mt-3" style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}>
                  {filter === 'suggested' ? 'Nothing waiting for review' : 'Nothing here yet'}
                </p>
                <p className="mx-auto mt-1" style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--cc-ink-soft)', maxWidth: 520 }}>
                  Suggestions appear a few minutes after a call ends, or after a text conversation goes quiet, when the patient said something a Z-code describes.
                </p>
              </div>
            ) : (
              <div className="mt-6 flex flex-col gap-3">
                {visible.map((c) => (
                  <SdohCaptureCard
                    key={c.id}
                    capture={c}
                    showPatient
                    onChanged={replace}
                    onOpenPatient={(id) => navigate(`/clinician-dashboard/patient/${id}`)}
                  />
                ))}
              </div>
            )}

            <section className="mt-10" aria-label="Rules each suggestion is checked against">
              <button
                type="button"
                onClick={() => setShowRules((v) => !v)}
                className="flex items-center gap-2"
                style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}
                aria-expanded={showRules}
              >
                <ChevronRight
                  size={16}
                  style={{ transform: showRules ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s ease', color: 'var(--cc-ink-faint)' }}
                  aria-hidden
                />
                Rules each suggestion is checked against
              </button>
              {showRules && (
                <div className="mt-3 flex flex-col gap-3">
                  {rules === null ? (
                    <p style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>Loading…</p>
                  ) : (
                    rules.map((r) => (
                      <div key={r.id} className="cc-card p-4">
                        <p style={{ fontSize: 13, fontWeight: 600, color: 'var(--cc-ink)', margin: 0 }}>{r.source}</p>
                        <p className="mt-1" style={{ fontSize: 14, lineHeight: 1.5, color: 'var(--cc-ink)', margin: 0 }}>
                          {r.paraphrase}
                        </p>
                        <p className="mt-1" style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--cc-ink-soft)', margin: 0 }}>
                          How it is applied: {r.howApplied}
                        </p>
                        {!r.reviewedBy && (
                          <p className="mt-1" style={{ fontSize: 12, color: 'var(--cc-amber)', margin: 0 }}>
                            Paraphrase, not yet confirmed by a compliance reviewer.
                          </p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </PageShell>
    </div>
  );
}
