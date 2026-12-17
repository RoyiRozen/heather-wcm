import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

/**
 * Shared "copy transcript" affordance — the familiar chat-UI copy button.
 * Used on every surface that renders a conversation transcript: the clinician
 * review modal (PatientProfilePage), Admin → Clinical Monitoring, and
 * Admin → Audit conversation logs.
 */

export interface CopyableTranscriptMessage {
  role: string;
  content: string;
}

export interface TranscriptCopyLabels {
  user?: string;
  assistant?: string;
}

/** Serialize a transcript into readable "Speaker: text" plain text. */
export function formatTranscriptForCopy(
  messages: CopyableTranscriptMessage[] | undefined | null,
  labels: TranscriptCopyLabels = {}
): string {
  const userLabel = labels.user ?? 'Patient';
  const assistantLabel = labels.assistant ?? 'Heather';
  return (messages ?? [])
    .filter((m) => m && m.role !== 'system' && typeof m.content === 'string' && m.content.trim())
    .map((m) => `${m.role === 'user' ? userLabel : assistantLabel}: ${m.content.trim()}`)
    .join('\n\n');
}

interface CopyTranscriptButtonProps {
  messages: CopyableTranscriptMessage[] | undefined | null;
  labels?: TranscriptCopyLabels;
  /** Optional visible text next to the icon (e.g. "Copy transcript"). Icon-only when omitted. */
  label?: string;
  className?: string;
  /** Called after a successful copy (e.g. to surface a page-level toast). */
  onCopied?: () => void;
}

export default function CopyTranscriptButton({
  messages,
  labels,
  label,
  className,
  onCopied,
}: CopyTranscriptButtonProps) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    },
    []
  );

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const text = formatTranscriptForCopy(messages, labels);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API unavailable (e.g. insecure context) — legacy fallback.
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(textarea);
      }
    }
    setCopied(true);
    onCopied?.();
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 2000);
  };

  const disabled = !formatTranscriptForCopy(messages, labels);

  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={disabled}
      aria-label={copied ? 'Transcript copied' : 'Copy transcript'}
      title={copied ? 'Copied!' : 'Copy transcript'}
      className={
        className ??
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#d3d7de] bg-white px-3 py-1.5 text-[13px] font-semibold text-[#1f2b37] transition-colors hover:border-[#4E7BA6] hover:bg-[#E6F1FB] disabled:cursor-not-allowed disabled:opacity-40'
      }
      style={copied ? { borderColor: '#cbe1d5', background: '#E5F0EA', color: '#345c4c' } : undefined}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {label ? <span>{copied ? 'Copied' : label}</span> : null}
    </button>
  );
}
