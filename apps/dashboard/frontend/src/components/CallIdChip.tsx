import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

/**
 * Small neutral pill showing a (truncated) Twilio call SID with click-to-copy.
 *
 * Rendered wherever a transcript / recording / escalation surface has a call
 * SID available so clinicians and devs can grab the exact ID for lookups and
 * Slack threads (call IDs + initials only — never PHI). Clipboard behavior
 * mirrors CopyTranscriptButton.
 */

interface CallIdChipProps {
  callSid: string | null | undefined;
  className?: string;
  /** Optional short prefix label, e.g. "Call". Defaults to none (SID only). */
  label?: string;
}

function truncateSid(sid: string): string {
  if (sid.length <= 14) return sid;
  return `${sid.slice(0, 8)}…${sid.slice(-4)}`;
}

export default function CallIdChip({ callSid, className, label }: CallIdChipProps) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    },
    []
  );

  const sid = typeof callSid === 'string' ? callSid.trim() : '';
  if (!sid) return null;

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(sid);
    } catch {
      // Clipboard API unavailable (e.g. insecure context) — legacy fallback.
      const textarea = document.createElement('textarea');
      textarea.value = sid;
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
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? 'Call SID copied' : `Copy call SID ${sid}`}
      title={copied ? 'Copied!' : `Copy call SID ${sid}`}
      className={
        className ??
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors'
      }
      style={{
        borderColor: copied ? 'rgba(78,140,115,0.45)' : 'rgba(17,17,17,0.12)',
        background: copied ? '#E5F0EA' : 'rgba(167,207,242,0.14)',
        color: copied ? '#4E8C73' : 'inherit',
      }}
    >
      {label ? <span>{copied ? 'Copied' : label}</span> : null}
      <span className="tabular-nums" style={{ fontSize: 12 }}>
        {copied && !label ? 'Copied' : truncateSid(sid)}
      </span>
      {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
    </button>
  );
}
