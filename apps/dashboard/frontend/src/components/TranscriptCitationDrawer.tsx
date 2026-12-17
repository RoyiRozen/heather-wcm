import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { FileX, X } from 'lucide-react';
import type { Transcript, TranscriptCitation } from '../api';

interface TranscriptCitationDrawerProps {
  open: boolean;
  transcripts: Transcript[];
  citation: TranscriptCitation | null;
  onClose: () => void;
  title?: string;
}

function findMessageIndexByQuote(
  messages: Array<{ content?: string }>,
  quote?: string
): number | undefined {
  const needle = quote?.trim();
  if (!needle) return undefined;
  const normalizedNeedle = needle.toLowerCase();
  const exact = messages.findIndex((message) =>
    String(message.content || '').toLowerCase().includes(normalizedNeedle)
  );
  if (exact >= 0) return exact;

  const compactNeedle = normalizedNeedle.replace(/\s+/g, ' ');
  const fuzzy = messages.findIndex((message) =>
    String(message.content || '').toLowerCase().replace(/\s+/g, ' ').includes(compactNeedle)
  );
  return fuzzy >= 0 ? fuzzy : undefined;
}

function renderHighlightedContent(content: string, quote?: string) {
  const trimmedQuote = quote?.trim();
  if (!trimmedQuote) return content;

  const lowerContent = content.toLowerCase();
  const lowerQuote = trimmedQuote.toLowerCase();
  const start = lowerContent.indexOf(lowerQuote);
  if (start < 0) return content;

  const end = start + trimmedQuote.length;
  return (
    <>
      {content.slice(0, start)}
      <mark className="rounded px-1" style={{ background: 'var(--cc-amber-bg)', color: '#774f2f' }}>{content.slice(start, end)}</mark>
      {content.slice(end)}
    </>
  );
}

function roleLabel(role: string): string {
  if (role === 'user') return 'Patient';
  if (role === 'assistant') return 'Heather';
  return role || 'Message';
}

export default function TranscriptCitationDrawer({
  open,
  transcripts,
  citation,
  onClose,
  title = 'Transcript',
}: TranscriptCitationDrawerProps) {
  const messageRefs = useRef<Array<HTMLDivElement | null>>([]);
  const transcript = useMemo(
    () => transcripts.find((item) => item.id === citation?.transcriptId) || null,
    [citation?.transcriptId, transcripts]
  );
  const messages = transcript?.messages || [];
  const activeIndex = useMemo(() => {
    if (!citation || !messages.length) return undefined;
    if (Number.isInteger(citation.messageIndex) && messages[citation.messageIndex]) {
      return citation.messageIndex;
    }
    return findMessageIndexByQuote(messages, citation.quote);
  }, [citation, messages]);

  useEffect(() => {
    if (!open || activeIndex === undefined) return;
    window.setTimeout(() => {
      messageRefs.current[activeIndex]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 60);
  }, [activeIndex, open]);

  if (!open) return null;

  // Portalled to <body> like the other dialogs: inside the zoomed app shell a
  // `fixed` layer sits under the sticky TopBar and its header gets clipped.
  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex justify-end"
      style={{ background: 'rgba(31,43,55,.45)', backdropFilter: 'blur(3px)' }}
    >
      <button
        type="button"
        className="absolute inset-0 cursor-default"
        aria-label="Close transcript"
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="relative flex h-full w-full max-w-2xl flex-col overflow-hidden border-l"
        style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)', boxShadow: 'var(--cc-shadow-lg)' }}
      >
        <div
          className="flex shrink-0 items-center justify-between gap-4 border-b px-6 py-4"
          style={{ borderColor: 'var(--cc-line)' }}
        >
          <div className="min-w-0">
            <p className="cc-eyebrow mb-1">{title}</p>
            <h3 className="truncate text-lg font-semibold" style={{ color: 'var(--cc-ink)' }}>
              {transcript
                ? `${transcript.channel === 'voice' ? 'Voice' : transcript.channel || 'Conversation'} · ${new Date(
                    transcript.startedAt || transcript.updatedAt || Date.now()
                  ).toLocaleString()}`
                : 'Transcript unavailable'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition hover:bg-[var(--cc-paper-2)]"
            style={{ color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' }}
            aria-label="Close"
          >
            <X size={18} aria-hidden />
          </button>
        </div>

        <div className="cc-scroll min-h-0 flex-1 overflow-y-auto p-6" style={{ background: 'var(--cc-paper)' }}>
          {!transcript ? (
            <div className="cc-empty">
              <FileX size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
              <strong>Transcript unavailable</strong>
              <p>Transcript message is not available in the current patient record.</p>
            </div>
          ) : messages.length === 0 ? (
            <div className="cc-empty">
              <FileX size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
              <strong>No transcript messages are available.</strong>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {messages.map((message, index) => {
                const active = activeIndex === index;
                const content = typeof message.content === 'string' ? message.content : String(message.content || '');
                return (
                  <div
                    key={`${transcript.id}-${index}`}
                    ref={(element) => {
                      messageRefs.current[index] = element;
                    }}
                    className="rounded-xl border p-4 text-[15px] transition"
                    style={{
                      background: 'var(--cc-card)',
                      borderColor: active ? 'var(--cc-sky-deep)' : 'var(--cc-line)',
                      boxShadow: active ? '0 0 0 3px rgba(167,207,242,0.45)' : 'none',
                    }}
                  >
                    <div className="mb-2 flex items-center justify-between gap-3">
                      <span className="cc-eyebrow">{roleLabel(message.role)}</span>
                      <span className="cc-mono text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                        #{index}
                      </span>
                    </div>
                    <div className="whitespace-pre-wrap break-words leading-7" style={{ color: 'var(--cc-ink)' }}>
                      {renderHighlightedContent(content, active ? citation?.quote : undefined)}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
