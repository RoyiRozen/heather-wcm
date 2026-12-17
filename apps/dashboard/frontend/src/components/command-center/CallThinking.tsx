/**
 * "What Heather had in mind" (FEATURE_CALL_THINKING): shown beside the
 * transcript on the patient profile. Before each of Heather's lines it lists
 * what changed in her instructions, the checks she ran (with their answers),
 * the system nudges she got, and call events. Nothing here is invented: every
 * item is a recorded instruction or tool answer from the call.
 *
 * Also: the "Next call prompt" preview button (before a call), which reads the
 * existing dev preview route and so only works where that route is mounted.
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, Bell, ChevronDown, ChevronLeft, ChevronRight, FileText, ListChecks, Sparkles, Wrench, X } from 'lucide-react';
import { api, type DevPatientNextCallPromptPreview } from '../../api';
import { getCallThinking, type CallThinkingView, type ThinkingItem, type ThinkingPrompt } from '../../api/call-thinking';

const PREVIEW_ROLES = new Set(['admin', 'developer', 'dev', 'technical_team']);

function storedRole(): string | null {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}') as { role?: string };
    return user.role ?? null;
  } catch {
    return null;
  }
}

function timeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

/** Loads the recorded thinking for a transcript; null when off, missing or not recorded. */
export function useCallThinking(transcriptId: string | null | undefined): CallThinkingView | null {
  const [view, setView] = useState<CallThinkingView | null>(null);
  useEffect(() => {
    setView(null);
    if (!transcriptId) return;
    let cancelled = false;
    getCallThinking(transcriptId)
      .then((v) => {
        if (!cancelled && v?.recorded) setView(v);
      })
      .catch(() => {
        /* flag off (404) or no access: plain transcript */
      });
    return () => {
      cancelled = true;
    };
  }, [transcriptId]);
  return view;
}

const cardStyle: CSSProperties = {
  background: 'var(--cc-card)',
  border: '1px solid var(--cc-line)',
  borderRadius: 'var(--cc-radius-sm)',
};

function Pill({ tone, children }: { tone: 'sage' | 'coral' | 'sky' | 'lavender' | 'sand'; children: React.ReactNode }) {
  const tones: Record<string, CSSProperties> = {
    sage: { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' },
    coral: { background: 'var(--cc-red-bg)', color: 'var(--cc-red)' },
    sky: { background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' },
    lavender: { background: 'var(--cc-lavender-bg)', color: 'var(--cc-lavender-deep)' },
    sand: { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' },
  };
  return (
    <span className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11.5px] font-semibold" style={tones[tone]}>
      {children}
    </span>
  );
}

function Expand({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1 text-[12px] font-semibold"
        style={{ color: 'var(--cc-sky-deep)' }}
      >
        <ChevronDown size={13} style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s' }} />
        {label}
      </button>
      {open && <div className="mt-1.5">{children}</div>}
    </div>
  );
}

function CodeBlock({ text }: { text: string }) {
  return (
    <pre
      className="cc-scroll max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-[10px] p-2 font-sans text-[12px] leading-[1.45]"
      style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
    >
      {text}
    </pre>
  );
}

function PromptChange({ item, onOpenPrompt }: { item: Extract<ThinkingItem, { kind: 'prompt' }>; onOpenPrompt: (index: number) => void }) {
  const hiddenAdded = item.addedCount - item.added.length;
  const hiddenRemoved = item.removedCount - item.removed.length;
  return (
    <div className="px-3 py-2.5" style={cardStyle}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0" style={{ color: 'var(--cc-lavender-deep)' }}>
          <Sparkles size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
            {item.label}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {item.first ? (
              <Pill tone="lavender">Instructions she started with</Pill>
            ) : (
              <>
                {item.addedCount > 0 && <Pill tone="sage">+{item.addedCount} {item.addedCount === 1 ? 'line' : 'lines'}</Pill>}
                {item.removedCount > 0 && <Pill tone="coral">−{item.removedCount} {item.removedCount === 1 ? 'line' : 'lines'}</Pill>}
                {item.addedCount === 0 && item.removedCount === 0 && <Pill tone="sky">Reworded</Pill>}
              </>
            )}
            <span className="text-[11.5px]" style={{ color: 'var(--cc-ink-faint)' }}>
              {timeOf(item.at)}
            </span>
          </div>
          {!item.first && (item.added.length > 0 || item.removed.length > 0) && (
            <Expand label="What changed">
              <div className="cc-scroll max-h-64 space-y-1 overflow-auto">
                {item.added.map((line, i) => (
                  <div key={`a${i}`} className="rounded-md px-2 py-1 text-[12px] leading-[1.45]" style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-slate)' }}>
                    <span className="font-semibold" style={{ color: 'var(--cc-green)' }}>+ </span>
                    {line}
                  </div>
                ))}
                {hiddenAdded > 0 && (
                  <div className="text-[11.5px]" style={{ color: 'var(--cc-ink-faint)' }}>
                    and {hiddenAdded} more added
                  </div>
                )}
                {item.removed.map((line, i) => (
                  <div key={`r${i}`} className="rounded-md px-2 py-1 text-[12px] leading-[1.45]" style={{ background: 'var(--cc-red-bg)', color: 'var(--cc-ink-soft)' }}>
                    <span className="font-semibold" style={{ color: 'var(--cc-red)' }}>− </span>
                    {line}
                  </div>
                ))}
                {hiddenRemoved > 0 && (
                  <div className="text-[11.5px]" style={{ color: 'var(--cc-ink-faint)' }}>
                    and {hiddenRemoved} more removed
                  </div>
                )}
              </div>
            </Expand>
          )}
          <button
            type="button"
            onClick={() => onOpenPrompt(item.promptIndex)}
            className="mt-1.5 inline-flex items-center gap-1 text-[12px] font-semibold"
            style={{ color: 'var(--cc-sky-deep)' }}
          >
            <FileText size={12} /> Full instructions at this point
          </button>
        </div>
      </div>
    </div>
  );
}

function ToolItem({ item }: { item: Extract<ThinkingItem, { kind: 'tool' }> }) {
  return (
    <div className="px-3 py-2.5" style={cardStyle}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0" style={{ color: 'var(--cc-sky-deep)' }}>
          <Wrench size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-semibold" style={{ color: 'var(--cc-slate)' }}>
              {item.label}
            </span>
            {item.ok ? <Pill tone="sage">Answered</Pill> : <Pill tone="coral">Failed</Pill>}
            <span className="text-[11.5px]" style={{ color: 'var(--cc-ink-faint)' }}>
              {timeOf(item.at)}
            </span>
          </div>
          {(item.args || item.answer) && (
            <Expand label="What she sent and what came back">
              {item.args && (
                <>
                  <div className="mb-1 text-[11.5px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
                    She sent
                  </div>
                  <CodeBlock text={item.args} />
                </>
              )}
              {item.answer && (
                <>
                  <div className="mb-1 mt-2 text-[11.5px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
                    {item.ok ? 'It answered' : 'Error'}
                  </div>
                  <CodeBlock text={item.answer} />
                </>
              )}
            </Expand>
          )}
        </div>
      </div>
    </div>
  );
}

function SmallItem({ icon, label, at, text }: { icon: React.ReactNode; label: string; at: string; text?: string | null }) {
  return (
    <div className="px-3 py-2" style={{ ...cardStyle, background: 'var(--cc-paper)' }}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0" style={{ color: 'var(--cc-ink-soft)' }}>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--cc-slate)' }}>
              {label}
            </span>
            <span className="text-[11.5px]" style={{ color: 'var(--cc-ink-faint)' }}>
              {timeOf(at)}
            </span>
          </div>
          {text && (
            <Expand label="The note she got">
              <CodeBlock text={text} />
            </Expand>
          )}
        </div>
      </div>
    </div>
  );
}

/** The items recorded before one of Heather's lines. */
export function ThinkingColumn({ items, onOpenPrompt }: { items: ThinkingItem[]; onOpenPrompt: (index: number) => void }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {items.map((item, i) => {
        if (item.kind === 'prompt') return <PromptChange key={i} item={item} onOpenPrompt={onOpenPrompt} />;
        if (item.kind === 'tool') return <ToolItem key={i} item={item} />;
        if (item.kind === 'nudge') return <SmallItem key={i} icon={<ArrowRight size={13} />} label={item.label} at={item.at} text={item.text} />;
        return <SmallItem key={i} icon={<Bell size={13} />} label={item.label} at={item.at} />;
      })}
    </div>
  );
}

/** Full text of one of the call's instruction versions, with a picker for the others. */
export function PromptViewer({
  prompts,
  index,
  onIndex,
  onClose,
  title,
  note,
}: {
  prompts: Pick<ThinkingPrompt, 'label' | 'at' | 'text' | 'lines'>[];
  index: number;
  onIndex?: (index: number) => void;
  onClose: () => void;
  title?: string;
  note?: string;
}) {
  const prompt = prompts[index];
  if (!prompt) return null;
  const many = prompts.length > 1 && onIndex;
  return (
    <div
      className="absolute inset-0 z-10 flex flex-col"
      style={{ background: 'var(--cc-paper)' }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4 sm:px-6" style={{ borderBottom: '1px solid var(--cc-line)' }}>
        <div className="min-w-0 flex-1">
          <h4 className="cc-display text-[16px] font-semibold" style={{ color: 'var(--cc-slate)' }}>
            {title ?? 'Heather’s instructions'}
          </h4>
          <div className="mt-1 text-[12.5px]" style={{ color: 'var(--cc-ink-soft)' }}>
            {prompt.label}
            {prompt.at ? ` · ${timeOf(prompt.at)}` : ''} · {prompt.lines} lines
          </div>
          {note && (
            <div className="mt-1 text-[12px]" style={{ color: 'var(--cc-ink-faint)' }}>
              {note}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {many && (
            <>
              <button
                type="button"
                className="cc-btn cc-btn--sm"
                disabled={index === 0}
                onClick={() => onIndex!(index - 1)}
                aria-label="Earlier version"
              >
                <ChevronLeft size={14} />
              </button>
              <select
                className="rounded-full px-3 py-1 text-[12.5px]"
                style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-slate)', maxWidth: 260 }}
                value={index}
                onChange={(e) => onIndex!(Number(e.target.value))}
              >
                {prompts.map((p, i) => (
                  <option key={i} value={i}>
                    {i + 1}. {p.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="cc-btn cc-btn--sm"
                disabled={index === prompts.length - 1}
                onClick={() => onIndex!(index + 1)}
                aria-label="Later version"
              >
                <ChevronRight size={14} />
              </button>
            </>
          )}
          <button onClick={onClose} className="rounded-full p-1.5 transition-colors hover:bg-black/[.06]" aria-label="Close instructions">
            <X size={18} style={{ color: 'var(--cc-ink-soft)' }} />
          </button>
        </div>
      </div>
      <pre
        className="cc-scroll flex-1 overflow-auto whitespace-pre-wrap break-words px-5 py-5 font-sans text-[13px] leading-[1.55] sm:px-6"
        style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-slate)' }}
      >
        {prompt.text}
      </pre>
    </div>
  );
}

/** One-line summary of a group of items: "2 instruction changes, 1 check". */
export function summarizeThinking(items: ThinkingItem[]): string {
  const prompts = items.filter((i) => i.kind === 'prompt').length;
  const tools = items.filter((i) => i.kind === 'tool').length;
  const other = items.length - prompts - tools;
  const parts = [
    prompts ? `${prompts} instruction ${prompts === 1 ? 'change' : 'changes'}` : '',
    tools ? `${tools} ${tools === 1 ? 'check' : 'checks'}` : '',
    other ? `${other} ${other === 1 ? 'note' : 'notes'}` : '',
  ].filter(Boolean);
  return parts.join(', ');
}

/** A folded "What Heather had in mind" row for narrow screens (the /try page sheet). */
export function ThinkingFold({
  items,
  onOpenPrompt,
  title = 'What Heather had in mind',
}: {
  items: ThinkingItem[];
  onOpenPrompt: (index: number) => void;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <div className="rounded-[12px]" style={{ background: 'var(--cc-lavender-bg)', border: '1px solid rgba(111,110,168,0.18)' }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <Sparkles size={14} style={{ color: 'var(--cc-lavender-deep)', flexShrink: 0 }} />
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-semibold" style={{ color: 'var(--cc-lavender-deep)' }}>
            {title}
          </span>
          <span className="block text-[11.5px]" style={{ color: 'var(--cc-ink-soft)' }}>
            {summarizeThinking(items)}
          </span>
        </span>
        <ChevronDown size={15} style={{ color: 'var(--cc-lavender-deep)', transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s' }} />
      </button>
      {open && (
        <div className="px-2 pb-2">
          <ThinkingColumn items={items} onOpenPrompt={onOpenPrompt} />
        </div>
      )}
    </div>
  );
}

/** PromptViewer in its own full-screen layer (for pages without a modal to sit in). */
export function PromptViewerOverlay(props: Parameters<typeof PromptViewer>[0]) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [props.onClose]);
  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-6"
      style={{ background: 'rgba(31,42,55,0.45)', height: '100dvh' }}
      onClick={props.onClose}
    >
      <div
        className="relative h-[92%] w-full max-w-3xl overflow-hidden rounded-t-[26px] sm:h-[86vh] sm:rounded-[22px]"
        style={{ boxShadow: 'var(--cc-shadow-lg)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <PromptViewer {...props} />
      </div>
    </div>,
    document.body
  );
}

/** Count of recorded items, for the header chip. */
export function useThinkingCounts(view: CallThinkingView | null) {
  return useMemo(() => {
    if (!view) return null;
    const all = [...Object.values(view.beforeLine).flat(), ...view.afterLastLine];
    return {
      promptChanges: Math.max(0, view.prompts.length - 1),
      tools: all.filter((i) => i.kind === 'tool').length,
    };
  }, [view]);
}

/**
 * "Next call prompt": the instructions Heather would start the patient's next
 * call with. Reads the dev preview route (admin and developer roles; mounted
 * only in development or with FEATURE_DEV_PATIENT_TOOLS).
 */
export function NextCallPromptButton({ patientId, portalStyle }: { patientId: string; portalStyle?: CSSProperties }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<DevPatientNextCallPromptPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const allowed = PREVIEW_ROLES.has(storedRole() ?? '');
  if (!allowed) return null;

  const load = () => {
    setOpen(true);
    setError(null);
    setLoading(true);
    api
      .getDevPatientNextCallPrompt(patientId)
      .then(setPreview)
      .catch(() => setError('The preview is not available on this server.'))
      .finally(() => setLoading(false));
  };

  const facts = preview
    ? [
        `Starts in: ${preview.initialPhase}`,
        preview.isReturningCheckIn ? 'Follow-up call (short opening)' : 'First call opening',
        preview.hasIdentityGatePrompt ? 'Checks identity first' : 'No identity check',
        `Tools: ${preview.toolSet}`,
      ]
    : [];

  return (
    <>
      <button type="button" onClick={load} className="cc-btn cc-btn--sm w-full justify-center" style={{ minHeight: 36 }}>
        <ListChecks size={14} /> Next call prompt
      </button>
      {open &&
        createPortal(
          <div
            className="cc-portal fixed inset-0 z-[999] flex items-end justify-center p-4 sm:items-center backdrop-blur-sm"
            style={{ ...portalStyle, background: 'rgba(31,43,55,0.45)' }}
            onClick={() => setOpen(false)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="cc-card relative flex h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-[var(--cc-radius)]"
              style={{ background: 'var(--cc-paper)', boxShadow: 'var(--cc-shadow-lg)' }}
            >
              {loading && (
                <div className="flex flex-1 items-center justify-center text-[14px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  Building the prompt…
                </div>
              )}
              {!loading && error && (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-[14px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  {error}
                  <button type="button" className="cc-btn cc-btn--sm" onClick={() => setOpen(false)}>
                    Close
                  </button>
                </div>
              )}
              {!loading && preview && (
                <PromptViewer
                  title="Next call: the instructions Heather starts with"
                  note={`Preview built now from the chart and protocol. ${facts.join(' · ')}`}
                  prompts={[
                    {
                      label: 'Before the call',
                      at: preview.generatedAt,
                      text: preview.systemPrompt,
                      lines: preview.systemPrompt.split('\n').length,
                    },
                  ]}
                  index={0}
                  onClose={() => setOpen(false)}
                />
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
