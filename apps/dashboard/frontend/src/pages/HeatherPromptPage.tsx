/**
 * Heather's instructions — clinician view of the live system prompt with a
 * revision-proposal flow (Protocol step 8 — Review & feedback).
 *
 * Clinicians read the prompt section by section and can suggest a revised
 * text. Nothing changes in the running system: a proposal pings the
 * developers (Royi / Rishabh), who approve or reject it here. Applying an
 * approved proposal to the live prompt remains a deliberate code change —
 * this page intentionally has no "save live prompt" action; History is a
 * read-only log of past decisions, not a revertible version store.
 *
 * Restyled onto the MedComm brand surface (`.cc-root`: Poppins, the white →
 * Sky → Peach wash, BrandWaves motif) to match the Clinician Dashboard and
 * the Reviews page.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  BookOpenText,
  Check,
  CheckCheck,
  ChevronDown,
  ClipboardList,
  History as HistoryIcon,
  MessageSquarePlus,
  X,
} from 'lucide-react';
import { api, type PromptRevisionProposal, type PromptSection } from '../api';
import { canApprovePromptRevisions } from '../lib/roleAccess';
import { KpiCard, KpiSkeleton, PageHeader, PageShell, Spinner } from '../components/command-center/primitives';
import '../lib/command-center/tokens.css';

type Tab = 'instructions' | 'suggestions' | 'history';

const EASE = [0.22, 1, 0.36, 1] as const;

function roleFromStorage(): string {
  try {
    const stored = localStorage.getItem('user');
    if (!stored) return 'user';
    return (JSON.parse(stored) as { role?: string }).role || 'user';
  } catch {
    return 'user';
  }
}

function formatWhen(value?: string | null) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const STATUS_STYLE: Record<PromptRevisionProposal['status'], { label: string; fg: string; bg: string }> = {
  pending: { label: 'Waiting for developer review', fg: '#8A5A2E', bg: 'var(--cc-amber-bg)' },
  approved: { label: 'Adopted', fg: '#3B6E59', bg: 'var(--cc-green-bg)' },
  rejected: { label: 'Not adopted', fg: '#B04431', bg: 'var(--cc-red-bg)' },
};

/* Reading measure for prompt text: ~75 characters, 15.5px, generous leading —
   the shell renders at zoom 0.8, so anything smaller lands under 12px. */
const READING = 'max-w-[75ch] whitespace-pre-wrap break-words text-[15.5px] leading-[1.75]';

const inputStyle: React.CSSProperties = {
  background: '#fff',
  border: '1px solid var(--cc-line-strong)',
  color: 'var(--cc-ink)',
};

export default function HeatherPromptPage() {
  const role = useMemo(roleFromStorage, []);
  const isDeveloper = canApprovePromptRevisions(role);

  const [tab, setTab] = useState<Tab>('instructions');
  const [sections, setSections] = useState<PromptSection[]>([]);
  const [proposals, setProposals] = useState<PromptRevisionProposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // section editing state
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editorText, setEditorText] = useState('');
  const [rationale, setRationale] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState<string | null>(null);

  // developer review state
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [actingOn, setActingOn] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [sectionsRes, proposalsRes] = await Promise.all([
        api.getPromptSections(),
        api.listPromptProposals(),
      ]);
      setSections(sectionsRes.sections);
      setProposals(proposalsRes.proposals);
    } catch {
      setError('Could not load Heather’s instructions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const pending = useMemo(() => proposals.filter((p) => p.status === 'pending'), [proposals]);
  const decided = useMemo(
    () =>
      proposals
        .filter((p) => p.status !== 'pending')
        .sort((a, b) => new Date(b.reviewedAt || b.createdAt).getTime() - new Date(a.reviewedAt || a.createdAt).getTime()),
    [proposals]
  );
  const adoptedCount = useMemo(() => proposals.filter((p) => p.status === 'approved').length, [proposals]);

  const startEditing = (section: PromptSection) => {
    setEditingKey(section.key);
    setEditorText(section.text);
    setRationale('');
    setSubmitted(null);
  };

  const submitProposal = async (section: PromptSection) => {
    if (!editorText.trim() || editorText.trim() === section.text.trim()) return;
    setSubmitting(true);
    try {
      const { proposal } = await api.createPromptProposal({
        sectionKey: section.key,
        proposedText: editorText,
        rationale: rationale.trim() || undefined,
      });
      setProposals((prev) => [proposal, ...prev]);
      setEditingKey(null);
      setSubmitted(section.key);
    } catch {
      setError('Could not submit the proposal. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const decide = async (proposal: PromptRevisionProposal, status: 'approved' | 'rejected') => {
    setActingOn(proposal.id);
    try {
      const { proposal: updated } = await api.reviewPromptProposal(proposal.id, {
        status,
        reviewNote: reviewNotes[proposal.id]?.trim() || undefined,
      });
      setProposals((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    } catch {
      setError('Could not update the proposal.');
    } finally {
      setActingOn(null);
    }
  };

  const TABS: Array<{ key: Tab; label: string; count?: number; icon: React.ReactNode }> = [
    { key: 'instructions', label: 'Instructions', icon: <BookOpenText size={14} /> },
    { key: 'suggestions', label: 'Suggestions', count: pending.length, icon: <MessageSquarePlus size={14} /> },
    { key: 'history', label: 'History', count: decided.length, icon: <HistoryIcon size={14} /> },
  ];

  return (
    <div className="cc-root">
      <PageShell narrow>
        <PageHeader
          eyebrow="MedComm · Heather's Prompt"
          title={<>Heather&apos;s instructions</>}
          sub="This is the live guidance Heather follows on every call. If something should change, suggest a revision. A developer reviews it before anything goes live. Nothing changes automatically."
        />

        {/* Intentionally a narrow reading column — it starts at the shared left
            edge of the shell rather than floating in the middle of the page. */}
        <div className="max-w-[900px]">
        {/* KPI strip */}
        <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
          {loading ? (
            <>
              <KpiSkeleton /> <KpiSkeleton /> <KpiSkeleton />
            </>
          ) : (
            <>
              <KpiCard
                eyebrow="Sections"
                value={sections.length}
                label="in the live prompt"
                accent="var(--cc-sky-deep)"
                icon={<BookOpenText size={17} />}
                delay={0}
              />
              <KpiCard
                eyebrow="Pending"
                value={pending.length}
                label="awaiting developer review"
                accent="var(--cc-amber)"
                icon={<ClipboardList size={17} />}
                delay={0.04}
              />
              <KpiCard
                eyebrow="Adopted"
                value={adoptedCount}
                label="suggestions approved to date"
                accent="var(--cc-green)"
                icon={<CheckCheck size={17} />}
                delay={0.08}
              />
            </>
          )}
        </div>

        {/* tabs — the shared chip treatment */}
        <div className="mb-6 flex flex-wrap gap-2" role="tablist" aria-label="Prompt views">
          {TABS.map(({ key, label, count, icon }) => {
            const active = tab === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(key)}
                className="cc-chip"
                style={{ padding: '8px 16px', fontSize: 14 }}
              >
                {icon}
                {label}
                {typeof count === 'number' && count > 0 && (
                  <span
                    className="cc-mono rounded-full px-2 py-0.5 text-xs font-semibold"
                    style={{
                      background: active ? 'rgba(255,255,255,0.18)' : 'var(--cc-paper-2)',
                      color: active ? '#fff' : 'var(--cc-ink-soft)',
                    }}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {error && (
          <p className="cc-banner cc-banner--error mb-4" role="alert">
            {error}
          </p>
        )}
        {loading && <Spinner />}

        {/* ---- Instructions ---- */}
        {!loading && tab === 'instructions' && (
          <div className="flex flex-col gap-4">
            {sections.map((section, index) => {
              const open = openKey === section.key;
              const editing = editingKey === section.key;
              return (
                <motion.div
                  key={section.key}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.3, delay: Math.min(index * 0.02, 0.3), ease: EASE }}
                  className="cc-card overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setOpenKey(open ? null : section.key);
                      if (editingKey === section.key) setEditingKey(null);
                    }}
                    aria-expanded={open}
                    className="flex min-h-[56px] w-full items-center justify-between gap-3 px-6 py-4 text-left transition-colors hover:bg-[#F3F8FD]"
                  >
                    <span className="min-w-0 break-words text-[16px] font-semibold" style={{ color: 'var(--cc-ink)' }}>{section.title}</span>
                    <ChevronDown
                      size={18}
                      aria-hidden
                      className="shrink-0 transition-transform"
                      style={{ color: 'var(--cc-ink-soft)', transform: open ? 'rotate(180deg)' : 'none' }}
                    />
                  </button>

                  {open && (
                    <div className="border-t px-6 py-6" style={{ borderColor: 'var(--cc-line)' }}>
                      {!editing && (
                        <>
                          <pre className={READING} style={{ fontFamily: 'inherit', color: 'var(--cc-ink)' }}>
                            {section.text}
                          </pre>
                          <div className="mt-6 flex flex-wrap items-center gap-3">
                            <button
                              type="button"
                              onClick={() => startEditing(section)}
                              className="cc-btn"
                            >
                              <MessageSquarePlus size={14} /> Suggest a revision
                            </button>
                            {submitted === section.key && (
                              <span className="inline-flex items-center gap-1.5 text-sm font-semibold" style={{ color: '#3B6E59' }}>
                                <Check size={15} aria-hidden /> Sent. The developers were notified.
                              </span>
                            )}
                          </div>
                        </>
                      )}

                      {editing && (
                        <div>
                          <label className="mb-1.5 block text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                            Your revised version
                          </label>
                          <textarea
                            value={editorText}
                            onChange={(event) => setEditorText(event.target.value)}
                            rows={Math.min(18, Math.max(6, editorText.split('\n').length + 1))}
                            className="w-full rounded-xl px-4 py-3 text-[15px] leading-[1.7]"
                            style={inputStyle}
                          />
                          <label className="mb-1.5 mt-4 block text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                            Why? <span className="font-normal" style={{ color: 'var(--cc-ink-soft)' }}>(optional, helps the developers)</span>
                          </label>
                          <input
                            value={rationale}
                            onChange={(event) => setRationale(event.target.value)}
                            placeholder="e.g. Patients get confused when Heather says…"
                            className="h-11 w-full rounded-xl px-4 text-[15px]"
                            style={inputStyle}
                          />
                          <div className="mt-4 flex flex-wrap justify-end gap-2">
                            <button type="button" onClick={() => setEditingKey(null)} className="cc-btn">
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={submitting || !editorText.trim() || editorText.trim() === section.text.trim()}
                              onClick={() => void submitProposal(section)}
                              className="cc-btn cc-btn--primary"
                            >
                              {submitting ? 'Sending…' : 'Send to developers'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </motion.div>
              );
            })}
          </div>
        )}

        {/* ---- Suggestions (pending) ---- */}
        {!loading && tab === 'suggestions' && (
          <div className="flex flex-col gap-4">
            {pending.length === 0 && (
              <div className="cc-card cc-empty">
                <span
                  className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
                  style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}
                >
                  <Check size={20} aria-hidden />
                </span>
                <strong>Nothing waiting on review</strong>
                <p>
                  Open a section under Instructions and press &ldquo;Suggest a revision&rdquo; to add one.
                </p>
              </div>
            )}
            {pending.map((proposal) => (
              <ProposalCard
                key={proposal.id}
                proposal={proposal}
                isDeveloper={isDeveloper}
                actingOn={actingOn}
                reviewNote={reviewNotes[proposal.id] ?? ''}
                onNoteChange={(value) => setReviewNotes((prev) => ({ ...prev, [proposal.id]: value }))}
                onDecide={(status) => void decide(proposal, status)}
              />
            ))}
          </div>
        )}

        {/* ---- History (decided) ---- */}
        {!loading && tab === 'history' && (
          <div className="flex flex-col gap-4">
            {decided.length === 0 && (
              <div className="cc-card cc-empty">
                <span
                  className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
                  style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
                >
                  <HistoryIcon size={20} aria-hidden />
                </span>
                <strong>No decisions yet</strong>
                <p>Approved and rejected suggestions will show up here as a log.</p>
              </div>
            )}
            {decided.map((proposal) => (
              <ProposalCard key={proposal.id} proposal={proposal} isDeveloper={false} actingOn={null} reviewNote="" onNoteChange={() => {}} onDecide={() => {}} historical />
            ))}
          </div>
        )}
        </div>
      </PageShell>
    </div>
  );
}

function ProposalCard({
  proposal,
  isDeveloper,
  actingOn,
  reviewNote,
  onNoteChange,
  onDecide,
  historical,
}: {
  proposal: PromptRevisionProposal;
  isDeveloper: boolean;
  actingOn: string | null;
  reviewNote: string;
  onNoteChange: (value: string) => void;
  onDecide: (status: 'approved' | 'rejected') => void;
  historical?: boolean;
}) {
  const style = STATUS_STYLE[proposal.status];
  const diffBlock = 'cc-scroll max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-xl p-4 text-[15px] leading-[1.7]';
  return (
    <div className="cc-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-words text-[17px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
            {proposal.sectionTitle || proposal.sectionKey}
          </h2>
          <p className="mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            {proposal.proposerName || 'A clinician'} · {formatWhen(proposal.createdAt)}
            {historical && proposal.reviewedAt ? ` · decided ${formatWhen(proposal.reviewedAt)}` : ''}
          </p>
        </div>
        <span className="rounded-full px-3 py-1 text-xs font-semibold" style={{ background: style.bg, color: style.fg }}>
          {style.label}
        </span>
      </div>

      {proposal.rationale && (
        <p
          className="mt-4 max-w-[75ch] rounded-xl px-4 py-3 text-[15px] italic leading-[1.65]"
          style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)', color: 'var(--cc-ink)' }}
        >
          &ldquo;{proposal.rationale}&rdquo;
        </p>
      )}

      {/* Diff blocks: removed text on the pale Coral fill, proposed text on the
          pale Sage fill, both with deepened text so they stay readable. */}
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <div className="min-w-0">
          <p className="cc-eyebrow mb-2" style={{ color: '#B04431' }}>
            Current
          </p>
          <pre
            className={diffBlock}
            style={{ fontFamily: 'inherit', border: '1px solid #f5b3a2', background: 'var(--cc-red-bg)', color: '#7a2f22' }}
          >
            {proposal.currentText}
          </pre>
        </div>
        <div className="min-w-0">
          <p className="cc-eyebrow mb-2" style={{ color: '#3B6E59' }}>
            Proposed
          </p>
          <pre
            className={diffBlock}
            style={{ fontFamily: 'inherit', border: '1px solid #cbe1d5', background: 'var(--cc-green-bg)', color: '#274a3c' }}
          >
            {proposal.proposedText}
          </pre>
        </div>
      </div>

      {proposal.reviewNote && (
        <p className="mt-4 max-w-[75ch] text-sm leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
          Developer note: <span style={{ color: 'var(--cc-ink)' }}>{proposal.reviewNote}</span>
        </p>
      )}

      {!historical && isDeveloper && proposal.status === 'pending' && (
        <div className="mt-5 border-t pt-5" style={{ borderColor: 'var(--cc-line)' }}>
          <input
            value={reviewNote}
            onChange={(event) => onNoteChange(event.target.value)}
            placeholder="Optional note back to the clinician…"
            aria-label="Note back to the clinician"
            className="mb-3 h-11 w-full rounded-xl px-4 text-[15px]"
            style={inputStyle}
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto max-w-[60ch] text-[13px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
              Approval doesn&apos;t change the live prompt; it green-lights the code change.
            </span>
            <button
              type="button"
              disabled={actingOn === proposal.id}
              onClick={() => onDecide('rejected')}
              className="cc-btn"
              style={{ color: '#B04431', borderColor: 'color-mix(in srgb, var(--cc-red) 40%, transparent)' }}
            >
              <X size={15} aria-hidden /> Reject
            </button>
            <button
              type="button"
              disabled={actingOn === proposal.id}
              onClick={() => onDecide('approved')}
              className="cc-btn cc-btn--primary"
            >
              <Check size={15} aria-hidden /> Approve
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
