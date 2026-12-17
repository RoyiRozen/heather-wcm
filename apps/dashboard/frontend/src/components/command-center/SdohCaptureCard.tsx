/**
 * One SDOH code-bank entry (FEATURE_SDOH_CODE_CAPTURE): the suggested Z-code,
 * the patient's own words, the rule checks that still need a human, and the
 * copy-paste documentation. Accept = the care-team sign-off the ICD-10-CM
 * guidelines require for patient-reported SDOH; dismiss / retract need a reason.
 * Shared by the code-bank page and the patient profile section.
 */
import { useState } from 'react';
import { Check, ClipboardCopy, MessageSquareQuote, TriangleAlert, Undo2, X } from 'lucide-react';
import { reviewSdohCapture, SDOH_DOMAIN_LABELS, type SdohCaptureView } from '../../api/sdoh-codes';
import { ActionButton } from './primitives';

const STATUS_STYLE: Record<string, { label: string; color: string; bg: string }> = {
  suggested: { label: 'Needs review', color: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' },
  accepted: { label: 'Accepted', color: 'var(--cc-green)', bg: 'var(--cc-green-bg)' },
  dismissed: { label: 'Dismissed', color: 'var(--cc-ink-soft)', bg: 'var(--cc-light-gray)' },
  retracted: { label: 'Retracted', color: 'var(--cc-ink-soft)', bg: 'var(--cc-light-gray)' },
};

function usDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return y && m && d ? `${Number(m)}/${Number(d)}/${y}` : iso;
}

const CHANNEL_LABEL: Record<string, string> = { voice: 'call', sms: 'text', web: 'web chat' };

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function SdohCaptureCard({
  capture,
  showPatient,
  onChanged,
  onOpenPatient,
}: {
  capture: SdohCaptureView;
  showPatient?: boolean;
  onChanged: (updated: SdohCaptureView) => void;
  onOpenPatient?: (patientId: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reasonFor, setReasonFor] = useState<'dismiss' | 'retract' | null>(null);
  const [reason, setReason] = useState('');
  const status = STATUS_STYLE[capture.status] ?? STATUS_STYLE.suggested;
  const quotes = [...capture.evidence].reverse();

  const submit = async (decision: 'accept' | 'dismiss' | 'retract', note?: string) => {
    setBusy(true);
    setError(null);
    try {
      const { capture: updated } = await reviewSdohCapture(capture.id, decision, note);
      setReasonFor(null);
      setReason('');
      onChanged(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the review');
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (await copyText(capture.documentation)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <article className="cc-card p-5" aria-label={`${capture.code} ${capture.title}`}>
      <div className="flex flex-wrap items-start gap-3">
        <span
          className="cc-mono shrink-0 rounded-lg px-2.5 py-1 font-bold"
          style={{ fontSize: 15, color: 'var(--cc-sky-deep)', background: 'var(--cc-sky-bg)' }}
        >
          {capture.code}
        </span>
        <div className="min-w-0 flex-1">
          <h3 style={{ fontSize: 16, fontWeight: 600, margin: 0, color: 'var(--cc-ink)' }}>{capture.title}</h3>
          <p className="mt-0.5" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
            {showPatient && (
              <>
                <button
                  type="button"
                  className="font-semibold underline-offset-2 hover:underline"
                  style={{ color: 'var(--cc-ink)' }}
                  onClick={() => onOpenPatient?.(capture.patientId)}
                >
                  {capture.patientName}
                </button>
                {' · '}
              </>
            )}
            {SDOH_DOMAIN_LABELS[capture.domain] ?? capture.domain} · heard on {CHANNEL_LABEL[capture.channel] ?? capture.channel}{' '}
            {usDate(capture.dateOfService)}
            {capture.mentions > 1 && ` · mentioned ${capture.mentions} times, last ${usDate(capture.lastSeen)}`}
          </p>
        </div>
        <span
          className="shrink-0 rounded-full font-semibold"
          style={{ color: status.color, background: status.bg, fontSize: 12, padding: '3px 10px', whiteSpace: 'nowrap' }}
        >
          {status.label}
        </span>
      </div>

      <div className="mt-4 flex flex-col gap-2">
        {quotes.slice(0, 3).map((e, i) => (
          <div key={`${e.transcriptId}-${e.turnIndex}-${i}`} className="flex gap-2" style={{ fontSize: 14, lineHeight: 1.5, color: 'var(--cc-ink)' }}>
            <MessageSquareQuote size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
            <span>
              “{e.quote}”
              <span style={{ color: 'var(--cc-ink-faint)', fontSize: 12 }}>
                {' '}
                · {CHANNEL_LABEL[e.channel] ?? e.channel} {usDate(e.dateOfService)}
              </span>
            </span>
          </div>
        ))}
      </div>

      {capture.warnings.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
          {capture.warnings.map((w) => (
            <li key={w} className="flex gap-2">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-amber)' }} aria-hidden />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-4 rounded-xl p-3" style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)' }}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="cc-eyebrow">Documentation</span>
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm font-semibold"
            style={{ color: 'var(--cc-sky-deep)', border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
          >
            {copied ? <Check size={14} aria-hidden /> : <ClipboardCopy size={14} aria-hidden />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <pre
          className="m-0 whitespace-pre-wrap break-words"
          style={{ fontFamily: 'inherit', fontSize: 13, lineHeight: 1.55, color: 'var(--cc-ink)' }}
        >
          {capture.documentation}
        </pre>
      </div>

      {capture.status !== 'suggested' && capture.reviewedByName && (
        <p className="mt-3" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
          {status.label} by {capture.reviewedByName}
          {capture.reviewedAt && ` on ${usDate(capture.reviewedAt)}`}
          {capture.reviewNote && `: “${capture.reviewNote}”`}
        </p>
      )}

      {error && (
        <p className="mt-3" role="alert" style={{ fontSize: 13, color: 'var(--cc-red)' }}>
          {error}
        </p>
      )}

      {reasonFor ? (
        <form
          className="mt-4 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim()) void submit(reasonFor, reason.trim());
          }}
        >
          <input
            autoFocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={reasonFor === 'dismiss' ? 'Why this does not apply (e.g. ride now arranged)' : 'Why this is being retracted'}
            className="min-w-0 flex-1 rounded-xl px-3 py-2 text-sm"
            style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
            maxLength={500}
          />
          <ActionButton variant="primary" disabled={busy || !reason.trim()} onClick={() => void submit(reasonFor, reason.trim())}>
            {reasonFor === 'dismiss' ? 'Dismiss' : 'Retract'}
          </ActionButton>
          <ActionButton onClick={() => setReasonFor(null)}>Cancel</ActionButton>
        </form>
      ) : capture.status === 'suggested' ? (
        <div className="mt-4 flex flex-wrap gap-2">
          <ActionButton variant="primary" disabled={busy} onClick={() => void submit('accept')}>
            <Check size={16} aria-hidden /> Accept: I reviewed this
          </ActionButton>
          <ActionButton disabled={busy} onClick={() => setReasonFor('dismiss')}>
            <X size={16} aria-hidden /> Dismiss
          </ActionButton>
        </div>
      ) : capture.status === 'accepted' ? (
        <div className="mt-4">
          <ActionButton disabled={busy} onClick={() => setReasonFor('retract')}>
            <Undo2 size={16} aria-hidden /> Retract
          </ActionButton>
        </div>
      ) : null}
    </article>
  );
}
