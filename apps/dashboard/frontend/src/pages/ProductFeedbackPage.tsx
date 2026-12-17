/**
 * Product Feedback board — the engineer approval surface of the clinician
 * input layer. AI drafts, engineers approve: nothing here applies a change;
 * an approved item is a to-do that `npm run feedback:export` turns into
 * docs/PRODUCT_FEEDBACK_TASKS.md + per-task handoff packets.
 *
 * Sections in fixed order (Safety → Bugs → Aspirational → Prompt/UX →
 * Unclear); within a section, priority rank. Duplicates collapse under their
 * original; conflicts are badges that expand to reasons.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bug,
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  Headphones,
  Inbox,
  LoaderCircle,
  Pencil,
  PenLine,
  ShieldAlert,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  api,
  type ClinicianFeedbackRecord,
  type ProductDevItemKind,
  type ProductDevItemPlan,
  type ProductDevItemRecord,
  type ProductDevItemSeverity,
} from '../api';
import { PageHeader, PageShell, Spinner } from '../components/command-center/primitives';

const SECTIONS: Array<{ heading: string; Icon: LucideIcon; tint: { bg: string; fg: string }; kinds: ProductDevItemKind[] }> = [
  { heading: 'Safety', Icon: ShieldAlert, tint: { bg: 'var(--cc-red-bg)', fg: 'var(--cc-red)' }, kinds: ['safety'] },
  { heading: 'Bug fixes', Icon: Bug, tint: { bg: 'var(--cc-amber-bg)', fg: 'var(--cc-amber)' }, kinds: ['bug'] },
  { heading: 'Aspirational / features', Icon: Sparkles, tint: { bg: 'var(--cc-lavender-bg)', fg: 'var(--cc-lavender-deep)' }, kinds: ['feature'] },
  { heading: 'Prompt & UX changes', Icon: PenLine, tint: { bg: 'var(--cc-sky-bg)', fg: 'var(--cc-sky-deep)' }, kinds: ['prompt_change', 'ux'] },
  { heading: 'Unclear, needs grounding', Icon: CircleHelp, tint: { bg: 'var(--cc-paper-2)', fg: 'var(--cc-ink-soft)' }, kinds: ['unclear'] },
];

const PILL = 'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold';
const FIELD_STYLE = { borderColor: 'var(--cc-line-strong)', background: 'white', color: 'var(--cc-ink)' } as const;

function severityStyle(severity: ProductDevItemSeverity): { bg: string; fg: string } {
  if (severity === 'critical' || severity === 'high') return { bg: '#FBE7E0', fg: '#B04431' };
  if (severity === 'medium') return { bg: '#F8EADB', fg: '#8A5A2E' };
  return { bg: '#E5F0EA', fg: '#3B6E59' };
}

const STATUS_STYLES: Record<string, { bg: string; fg: string }> = {
  proposed: { bg: 'var(--cc-sky-bg)', fg: 'var(--cc-sky-deeper)' },
  approved: { bg: '#E5F0EA', fg: '#3B6E59' },
  rejected: { bg: 'var(--cc-paper-2)', fg: 'var(--cc-ink-soft)' },
  exported: { bg: 'var(--cc-lavender-bg)', fg: 'var(--cc-lavender-deep)' },
  in_progress: { bg: '#F8EADB', fg: '#8A5A2E' },
  done: { bg: '#E5F0EA', fg: '#3B6E59' },
};

function byRank(a: ProductDevItemRecord, b: ProductDevItemRecord): number {
  const rankA = a.priorityRank ?? Number.MAX_SAFE_INTEGER;
  const rankB = b.priorityRank ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;
  return a.createdAt < b.createdAt ? -1 : 1;
}

/** Newline-list editor used for the plan's array fields. */
function ListField({ label, values, onChange }: { label: string; values: string[]; onChange: (next: string[]) => void }) {
  return (
    <label className="block">
      <span className="cc-eyebrow">{label}</span>
      <textarea
        value={values.join('\n')}
        onChange={(event) => onChange(event.target.value.split('\n').map((line) => line.trim()).filter(Boolean))}
        rows={Math.max(2, values.length + 1)}
        className="mt-1.5 w-full rounded-xl border px-3 py-2 text-sm leading-relaxed"
        style={FIELD_STYLE}
      />
    </label>
  );
}

export default function ProductFeedbackPage() {
  const [items, setItems] = useState<ProductDevItemRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [showResolved, setShowResolved] = useState(false);
  const [openItemId, setOpenItemId] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [rejectNoteFor, setRejectNoteFor] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');
  const [editingPlanFor, setEditingPlanFor] = useState<string | null>(null);
  const [planDraft, setPlanDraft] = useState<ProductDevItemPlan>({});
  const [sourceFeedback, setSourceFeedback] = useState<Record<string, ClinicianFeedbackRecord>>({});
  const [audioUrls, setAudioUrls] = useState<Record<string, string>>({});
  const audioUrlsRef = useRef(audioUrls);
  audioUrlsRef.current = audioUrls;

  const load = useCallback(async () => {
    try {
      const result = await api.listProductDevItems();
      setItems(result.items);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to load the board');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    Object.values(audioUrlsRef.current).forEach((url) => URL.revokeObjectURL(url));
  }, []);

  // Load the original clinician feedback (words + voice memo) for the open card.
  useEffect(() => {
    if (!openItemId) return;
    const item = items.find((candidate) => candidate.id === openItemId);
    const feedbackId = item?.sourceFeedbackIds?.[0];
    if (!feedbackId || sourceFeedback[feedbackId]) return;
    void api
      .getClinicianFeedback(feedbackId)
      .then(async (result) => {
        setSourceFeedback((current) => ({ ...current, [feedbackId]: result.feedback }));
        if (result.feedback.audioLocator) {
          try {
            const blob = await api.getClinicianFeedbackAudioBlob(feedbackId);
            setAudioUrls((current) => ({ ...current, [feedbackId]: URL.createObjectURL(blob) }));
          } catch {
            // memo unavailable — the text is still shown
          }
        }
      })
      .catch(() => undefined);
  }, [openItemId, items, sourceFeedback]);

  const update = async (itemId: string, changes: Parameters<typeof api.updateProductDevItem>[1], successMessage: string) => {
    setBusyItemId(itemId);
    try {
      const { item } = await api.updateProductDevItem(itemId, changes);
      setItems((current) => current.map((candidate) => (candidate.id === item.id ? item : candidate)));
      toast.success(successMessage);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Update failed');
    } finally {
      setBusyItemId(null);
    }
  };

  const visible = useMemo(
    () => items.filter((item) => (showResolved ? true : item.status !== 'rejected' && item.status !== 'done')),
    [items, showResolved]
  );
  const originals = useMemo(() => visible.filter((item) => !item.duplicateOfItemId), [visible]);
  const duplicatesOf = useMemo(() => {
    const map: Record<string, ProductDevItemRecord[]> = {};
    for (const item of visible) {
      if (item.duplicateOfItemId) (map[item.duplicateOfItemId] ??= []).push(item);
    }
    return map;
  }, [visible]);

  const counts = useMemo(
    () => ({
      proposed: items.filter((item) => item.status === 'proposed').length,
      approved: items.filter((item) => item.status === 'approved').length,
      exported: items.filter((item) => item.status === 'exported').length,
    }),
    [items]
  );

  const itemTitle = (itemId: string) => items.find((candidate) => candidate.id === itemId)?.title ?? itemId.slice(0, 8);

  const renderCard = (item: ProductDevItemRecord) => {
    const severity = severityStyle(item.severity);
    const statusStyleEntry = STATUS_STYLES[item.status] ?? STATUS_STYLES.proposed;
    const isOpen = openItemId === item.id;
    const busy = busyItemId === item.id;
    const feedbackId = item.sourceFeedbackIds?.[0];
    const feedback = feedbackId ? sourceFeedback[feedbackId] : undefined;
    const duplicates = duplicatesOf[item.id] ?? [];
    const plan = item.plan ?? {};

    return (
      <div key={item.id} id={`item-${item.id}`} className="cc-card mb-3 overflow-hidden">
        <button className="w-full px-6 py-5 text-left transition-colors hover:bg-[#F3F8FD]" aria-expanded={isOpen} onClick={() => setOpenItemId(isOpen ? null : item.id)}>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`${PILL} capitalize`} style={{ background: severity.bg, color: severity.fg }}>
              {item.severity} · {item.kind === 'prompt_change' ? 'prompt' : item.kind}
            </span>
            <span className={`${PILL} capitalize`} style={{ background: statusStyleEntry.bg, color: statusStyleEntry.fg }}>
              {item.status.replace('_', ' ')}
            </span>
            {item.priorityRank != null && (
              <span className="cc-mono text-[13px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>#{item.priorityRank}</span>
            )}
            {item.conflicts.length > 0 && (
              <span className={PILL} style={{ background: '#F8EADB', color: '#8A5A2E' }}>
                <AlertTriangle size={12} aria-hidden/> Conflicts ({item.conflicts.length})
              </span>
            )}
            {duplicates.length > 0 && (
              <span className={PILL} style={{ background: 'var(--cc-lavender-bg)', color: 'var(--cc-lavender-deep)' }}>
                <Copy size={12} aria-hidden/> {duplicates.length} duplicate{duplicates.length === 1 ? '' : 's'}
              </span>
            )}
            <ChevronDown size={18} aria-hidden className="ml-auto shrink-0 transition-transform" style={{ color: 'var(--cc-ink-soft)', transform: isOpen ? 'rotate(180deg)' : undefined }}/>
          </div>
          <h3 className="mt-3 break-words text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>{item.title}</h3>
          {item.affectedWorkflow && (
            <p className="mt-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>Affected: {item.affectedWorkflow}</p>
          )}
        </button>

        {isOpen && (
          <div className="border-t px-6 pb-6" style={{ borderColor: 'var(--cc-line)' }}>
            <p className="mt-5 max-w-[75ch] text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{item.summary}</p>

            {item.conflicts.length > 0 && (
              <div className="mt-4 rounded-xl p-4" style={{ background: '#F8EADB', border: '1px solid #e5bf92' }}>
                <div className="cc-eyebrow" style={{ color: '#774f2f' }}>Conflicts: never auto-resolved</div>
                {item.conflicts.map((conflict, index) => (
                  <p key={index} className="mt-1.5 text-sm leading-relaxed" style={{ color: '#774f2f' }}>
                    <a href={`#item-${conflict.itemId}`} className="font-semibold underline">{itemTitle(conflict.itemId)}</a> : {conflict.reason}
                  </p>
                ))}
              </div>
            )}

            {feedback && (
              <div className="mt-4 rounded-xl p-4" style={{ background: 'var(--cc-sky-bg)', border: '1px solid #cce3f7' }}>
                <div className="cc-eyebrow" style={{ color: '#33526f' }}>
                  Clinician's original words{feedback.stepContext ? ` · Day ${feedback.stepContext.protocolDay}: ${feedback.stepContext.label}` : ''}
                </div>
                {feedback.body && <p className="mt-2 max-w-[75ch] whitespace-pre-wrap text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{feedback.body}</p>}
                {feedbackId && audioUrls[feedbackId] && (
                  /* Recording block — same layout as the review players. */
                  <div className="mt-3 flex items-center gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white" style={{ color: 'var(--cc-sky-deep)' }}>
                      <Headphones size={18} aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="cc-eyebrow mb-1">Voice memo</div>
                      <audio controls src={audioUrls[feedbackId]} className="block h-10 w-full"/>
                    </div>
                  </div>
                )}
              </div>
            )}

            {item.evidence.length > 0 && (
              <div className="mt-5">
                <div className="cc-eyebrow">Transcript evidence</div>
                {item.evidence.map((evidence, index) => (
                  <blockquote key={index} className="mt-2 flex gap-3 rounded-xl px-4 py-3 text-sm leading-relaxed" style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)', color: 'var(--cc-ink)' }}>
                    <span className="cc-mono shrink-0 text-[13px] font-semibold not-italic" style={{ color: 'var(--cc-ink-soft)' }}>[{evidence.label}]</span>
                    <span className="min-w-0 italic">{evidence.quote}</span>
                  </blockquote>
                ))}
              </div>
            )}

            {/* Plan — read view, or inline editor before approval */}
            {editingPlanFor === item.id ? (
              <div className="mt-5 space-y-4 rounded-xl border p-4" style={{ borderColor: 'var(--cc-sky-deep)', boxShadow: '0 0 0 3px rgba(167,207,242,0.35)' }}>
                <label className="block">
                  <span className="cc-eyebrow">Approach</span>
                  <textarea
                    value={planDraft.approach ?? ''}
                    onChange={(event) => setPlanDraft((current) => ({ ...current, approach: event.target.value }))}
                    rows={3}
                    className="mt-1.5 w-full rounded-xl border px-3 py-2 text-sm leading-relaxed"
                    style={FIELD_STYLE}
                  />
                </label>
                <ListField label="Likely files" values={planDraft.likelyFiles ?? []} onChange={(next) => setPlanDraft((current) => ({ ...current, likelyFiles: next }))}/>
                <ListField label="Tests to update" values={planDraft.testsToUpdate ?? []} onChange={(next) => setPlanDraft((current) => ({ ...current, testsToUpdate: next }))}/>
                <ListField label="Risks" values={planDraft.risks ?? []} onChange={(next) => setPlanDraft((current) => ({ ...current, risks: next }))}/>
                <ListField label="Acceptance criteria" values={planDraft.acceptanceCriteria ?? []} onChange={(next) => setPlanDraft((current) => ({ ...current, acceptanceCriteria: next }))}/>
                <ListField label="Open questions" values={planDraft.openQuestions ?? []} onChange={(next) => setPlanDraft((current) => ({ ...current, openQuestions: next }))}/>
                <div className="flex justify-end gap-2 pt-1">
                  <button onClick={() => setEditingPlanFor(null)} className="cc-btn cc-btn--sm">Cancel</button>
                  <button
                    disabled={busy}
                    onClick={() => { void update(item.id, { plan: planDraft }, 'Plan updated.'); setEditingPlanFor(null); }}
                    className="cc-btn cc-btn--sm cc-btn--primary"
                  >Save plan</button>
                </div>
              </div>
            ) : (
              <div className="mt-5 rounded-xl p-4" style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)' }}>
                <div className="flex items-center justify-between gap-3">
                  <div className="cc-eyebrow">Proposed plan</div>
                  <button
                    onClick={() => { setEditingPlanFor(item.id); setPlanDraft(plan); }}
                    className="cc-btn cc-btn--sm"
                  ><Pencil size={13} aria-hidden/> Edit plan</button>
                </div>
                {plan.approach && <p className="mt-2 max-w-[75ch] text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{plan.approach}</p>}
                {(plan.likelyFiles?.length ?? 0) > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    <span className="font-semibold">Files:</span> {plan.likelyFiles!.map((file) => <code key={file} className="cc-mono break-all rounded-md bg-white px-1.5 py-0.5" style={{ border: '1px solid var(--cc-line)' }}>{file}</code>)}
                  </div>
                )}
                {(plan.acceptanceCriteria?.length ?? 0) > 0 && (
                  <ul className="mt-3 list-disc space-y-1 pl-5 text-sm leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
                    {plan.acceptanceCriteria!.map((criterion, index) => <li key={index}>{criterion}</li>)}
                  </ul>
                )}
                {(plan.openQuestions?.length ?? 0) > 0 && (
                  <div className="mt-3 text-sm leading-relaxed" style={{ color: '#8A5A2E' }}>
                    <span className="font-semibold">Open questions:</span> {plan.openQuestions!.join(' · ')}
                  </div>
                )}
              </div>
            )}

            {item.reviewNote && (
              <p className="mt-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Reviewer note: {item.reviewNote}</p>
            )}

            {/* Actions */}
            <div className="mt-5 flex flex-wrap items-center gap-2 border-t pt-5" style={{ borderColor: 'var(--cc-line)' }}>
              {rejectNoteFor === item.id ? (
                <>
                  <input
                    autoFocus
                    value={rejectNote}
                    onChange={(event) => setRejectNote(event.target.value)}
                    placeholder="Why is this rejected? (required)"
                    aria-label="Rejection reason"
                    className="h-10 min-w-56 flex-1 rounded-xl border px-3 text-sm"
                    style={FIELD_STYLE}
                  />
                  <button
                    disabled={busy || !rejectNote.trim()}
                    onClick={() => { void update(item.id, { status: 'rejected', reviewNote: rejectNote.trim() }, 'Item rejected.'); setRejectNoteFor(null); setRejectNote(''); }}
                    className="cc-btn cc-btn--danger"
                  >Confirm reject</button>
                  <button onClick={() => { setRejectNoteFor(null); setRejectNote(''); }} aria-label="Cancel rejection" className="cc-btn h-10 w-10 !px-0"><X size={15} aria-hidden/></button>
                </>
              ) : (
                <>
                  {item.status !== 'approved' && item.status !== 'exported' && (
                    <button
                      disabled={busy}
                      onClick={() => void update(item.id, { status: 'approved' }, 'Approved. Run npm run feedback:export to hand off.')}
                      className="cc-btn cc-btn--primary"
                    >{busy ? <LoaderCircle className="animate-spin" size={15} aria-hidden/> : <Check size={15} aria-hidden/>} Approve</button>
                  )}
                  {item.status !== 'rejected' && (
                    <button
                      disabled={busy}
                      onClick={() => setRejectNoteFor(item.id)}
                      className="cc-btn"
                      style={{ color: '#B04431' }}
                    >Reject…</button>
                  )}
                  <label className="ml-auto flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
                    Rank
                    <input
                      type="number"
                      min={1}
                      defaultValue={item.priorityRank ?? ''}
                      onBlur={(event) => {
                        const parsed = Number(event.target.value);
                        const nextRank = Number.isFinite(parsed) && parsed >= 1 ? Math.round(parsed) : null;
                        if (nextRank !== item.priorityRank) void update(item.id, { priorityRank: nextRank }, 'Rank updated.');
                      }}
                      className="h-10 w-20 rounded-xl border px-3 text-sm tabular-nums"
                      style={FIELD_STYLE}
                    />
                  </label>
                  <select
                    value=""
                    onChange={(event) => {
                      if (event.target.value) void update(item.id, { duplicateOfItemId: event.target.value }, 'Merged as duplicate.');
                    }}
                    aria-label="Merge as duplicate of another item"
                    className="h-10 max-w-[16rem] rounded-xl border px-3 text-[13px]"
                    style={{ ...FIELD_STYLE, color: 'var(--cc-ink-soft)' }}
                  >
                    <option value="">Merge as duplicate of…</option>
                    {originals
                      .filter((candidate) => candidate.id !== item.id)
                      .map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>{candidate.title.slice(0, 60)}</option>
                      ))}
                  </select>
                </>
              )}
            </div>

            {/* Collapsed duplicates */}
            {duplicates.length > 0 && (
              <details className="mt-4 rounded-xl border p-4" style={{ borderColor: 'var(--cc-line)' }}>
                <summary className="cursor-pointer text-sm font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
                  <Copy size={13} className="mr-1.5 inline -mt-0.5" aria-hidden />{duplicates.length} duplicate{duplicates.length === 1 ? '' : 's'} merged under this item
                </summary>
                {duplicates.map((duplicate) => (
                  <div key={duplicate.id} className="mt-2 rounded-xl p-3 text-[13px] leading-relaxed" style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)' }}>
                    <span className="font-semibold" style={{ color: 'var(--cc-ink)' }}>{duplicate.title}</span>
                    <span className="ml-2" style={{ color: 'var(--cc-ink-soft)' }}>{duplicate.summary.slice(0, 140)}</span>
                    <button
                      onClick={() => void update(duplicate.id, { duplicateOfItemId: null }, 'Unmerged.')}
                      className="ml-2 font-semibold underline"
                      style={{ color: 'var(--cc-sky-deep)' }}
                    >unmerge</button>
                  </div>
                ))}
              </details>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="cc-root">
      <PageShell narrow>
        <PageHeader
          eyebrow="Developer tools · clinician input layer"
          title="Product Feedback"
          sub="Clinician feedback, triaged into engineering proposals. AI drafts, you approve. Approval never changes the running system."
          actions={
            <label className="cc-chip cursor-pointer" style={{ padding: '8px 14px' }}>
              <input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.target.checked)} className="h-4 w-4 accent-[#4E7BA6]"/>
              Show rejected &amp; done
            </label>
          }
        />

        {/* Intentionally a narrow reading column — it starts at the shared left
            edge of the shell rather than floating in the middle of the page. */}
        <div className="max-w-[980px]">
          <div className="mb-8 flex flex-wrap items-center gap-3">
            {([['Proposed', counts.proposed], ['Approved', counts.approved], ['Exported', counts.exported]] as const).map(([label, count]) => (
              <div key={label} className="cc-card min-w-[8.5rem] px-5 py-3.5" style={{ borderRadius: 'var(--cc-radius-sm)' }}>
                <div className="cc-eyebrow">{label}</div>
                <div className="mt-0.5 text-[22px] font-semibold tabular-nums" style={{ color: 'var(--cc-ink)' }}>{count}</div>
              </div>
            ))}
            <span className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              Approved items export with <code className="cc-mono rounded-md bg-white px-1.5 py-0.5" style={{ border: '1px solid var(--cc-line)' }}>npm run feedback:export</code>
            </span>
          </div>

        {loading ? (
          <Spinner />
        ) : originals.length === 0 ? (
          <div className="cc-card cc-empty">
            <span
              className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
              style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
            >
              <Inbox size={20} aria-hidden />
            </span>
            <strong>No proposals yet</strong>
            <p>
              Run a Test Lab checkpoint and submit clinician input. Triaged proposals land here automatically.
            </p>
          </div>
        ) : (
          SECTIONS.map((section) => {
            const sectionItems = originals.filter((item) => section.kinds.includes(item.kind)).sort(byRank);
            if (sectionItems.length === 0) return null;
            return (
              <section key={section.heading} className="mb-8">
                <h2 className="mb-3 flex items-center gap-2.5 text-[17px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
                  <span
                    aria-hidden
                    className="flex h-8 w-8 items-center justify-center rounded-xl"
                    style={{ background: section.tint.bg, color: section.tint.fg }}
                  >
                    <section.Icon size={16} />
                  </span>
                  {section.heading}
                  <span className="text-[13px] font-medium tabular-nums" style={{ color: 'var(--cc-ink-soft)' }}>({sectionItems.length})</span>
                </h2>
                {sectionItems.map(renderCard)}
              </section>
            );
          })
        )}
        </div>
      </PageShell>
    </div>
  );
}
