/**
 * One after-call summary text (FEATURE_PATIENT_SUMMARY): exactly what the
 * patient gets (or got), the checks it raised, where each line came from, and
 * for a summary waiting for review: Approve and send / Edit / Don't send.
 * Used by the Visit summaries queue and the patient profile card.
 * Brand: status as a pill, a single neutral Sky outline, Poppins, no left stroke.
 */
import { useState } from 'react';
import { Check, ChevronDown, ChevronUp, MessageSquareText, Pencil, X } from 'lucide-react';
import {
  approvePatientSummary,
  dismissPatientSummary,
  type DismissReason,
  type PatientSummaryView,
} from '../../api/patient-summaries';
import {
  CHECK_LABEL,
  DELIVERY_LABEL,
  DISMISS_OPTIONS,
  SECTION_LABEL,
  STATUS_LABEL,
  TONE_STYLE,
  WORDING_NOT_REVIEWED,
  checkTone,
  closedReason,
  editErrorMessage,
  formatWhen,
  orderedChecks,
  smsSegments,
  statusTone,
} from '../../lib/command-center/patientSummaries';

interface Props {
  summary: PatientSummaryView;
  showPatient?: boolean;
  onChanged(updated: PatientSummaryView): void;
  onOpenPatient?(patientId: string): void;
}

type Mode = 'view' | 'edit' | 'dismiss';

function Pill({ label, tone }: { label: string; tone: keyof typeof TONE_STYLE }) {
  const style = TONE_STYLE[tone];
  return (
    <span
      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-semibold"
      style={{ color: style.color, background: style.background, border: '1px solid var(--cc-line)' }}
    >
      {label}
    </span>
  );
}

export function PatientSummaryCard({ summary, showPatient, onChanged, onOpenPatient }: Props) {
  const [mode, setMode] = useState<Mode>('view');
  const [draft, setDraft] = useState(summary.text ?? '');
  const [reason, setReason] = useState<DismissReason>('not_needed');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);

  const reviewable = summary.status === 'needs_review';
  const checks = orderedChecks(summary.codes);
  const closed = closedReason(summary);
  const text = mode === 'edit' ? draft : summary.text ?? '';

  async function run(action: () => Promise<{ summary: PatientSummaryView }>) {
    setBusy(true);
    setError(null);
    try {
      const res = await action();
      setMode('view');
      onChanged(res.summary);
    } catch (err) {
      setError(editErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="cc-card p-5" style={{ border: '1px solid var(--cc-line)' }}>
      <header className="flex flex-wrap items-center gap-2">
        {showPatient && (
          <button
            type="button"
            className="font-semibold underline-offset-2 hover:underline"
            style={{ fontSize: 15, color: 'var(--cc-ink)' }}
            onClick={() => onOpenPatient?.(summary.patientId)}
          >
            {summary.patientName ?? 'Name not recorded'}
          </button>
        )}
        <Pill label={STATUS_LABEL[summary.status]} tone={statusTone(summary.status)} />
        {summary.testCall && <Pill label="Test call" tone="neutral" />}
        {summary.edited && <Pill label="Edited" tone="neutral" />}
        <span className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          Call ended {formatWhen(summary.conversationEndedAt ?? summary.createdAt)}
        </span>
      </header>

      {closed && (
        <p className="mt-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          {summary.status === 'skipped' || summary.status === 'dismissed' ? 'Not sent: ' : ''}
          {closed}
        </p>
      )}
      {summary.status === 'sent' && (
        <p className="mt-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          Sent {formatWhen(summary.sentAt)}
          {summary.deliveryStatus ? ` · ${DELIVERY_LABEL[summary.deliveryStatus]}` : ''}
        </p>
      )}

      {checks.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Checks">
          {checks.map((code) => (
            <Pill key={code} label={CHECK_LABEL[code]} tone={checkTone(code)} />
          ))}
        </div>
      )}
      {reviewable && !summary.wordingReviewed && (
        <p className="mt-2 text-[12px]" style={{ color: 'var(--cc-amber)' }}>
          {WORDING_NOT_REVIEWED}
        </p>
      )}

      {/* The text, as the patient's phone shows it. */}
      {mode === 'edit' ? (
        <div className="mt-3">
          <label className="text-[13px] font-semibold" style={{ color: 'var(--cc-ink)' }} htmlFor={`summary-edit-${summary.id}`}>
            Edit the text
          </label>
          <textarea
            id={`summary-edit-${summary.id}`}
            className="mt-1 w-full rounded-xl p-3 text-sm leading-relaxed"
            style={{ border: '1px solid var(--cc-sky-deep)', background: 'var(--cc-card)', color: 'var(--cc-ink)', minHeight: 260 }}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </div>
      ) : (
        text && (
          <div
            className="mt-3 whitespace-pre-wrap rounded-xl p-4 text-sm leading-relaxed"
            style={{ border: '1px solid var(--cc-sky)', background: 'var(--cc-sky-bg)', color: 'var(--cc-ink)' }}
          >
            {text}
          </div>
        )
      )}
      {text && (
        <p className="mt-1 text-[12px]" style={{ color: 'var(--cc-ink-faint)' }}>
          {text.length} characters · {smsSegments(text)} text{smsSegments(text) === 1 ? '' : 's'}
          {summary.readingGrade !== null ? ` · reading grade ${summary.readingGrade}` : ''}
        </p>
      )}

      {/* Where each line came from. */}
      {summary.items.length > 0 && (
        <div className="mt-3">
          <button
            type="button"
            className="inline-flex items-center gap-1 text-[13px] font-semibold"
            style={{ color: 'var(--cc-sky-deep)' }}
            aria-expanded={sourcesOpen}
            onClick={() => setSourcesOpen((o) => !o)}
          >
            {sourcesOpen ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
            Where each line came from
          </button>
          {sourcesOpen && (
            <ul className="mt-2 flex flex-col gap-2">
              {summary.items.map((item) => (
                <li
                  key={`${item.section}-${item.index}`}
                  className="rounded-xl p-3 text-[13px] leading-snug"
                  style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-paper)' }}
                >
                  <p className="text-[12px] font-semibold uppercase tracking-wide" style={{ color: 'var(--cc-ink-faint)' }}>
                    {SECTION_LABEL[item.section]}
                  </p>
                  <p className="mt-0.5 font-semibold" style={{ color: 'var(--cc-ink)' }}>
                    {item.text}
                  </p>
                  {item.codes.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {orderedChecks(item.codes).map((code) => (
                        <Pill key={code} label={CHECK_LABEL[code]} tone={checkTone(code)} />
                      ))}
                    </div>
                  )}
                  {item.turns.map((t) => (
                    <p key={`t-${t.n}`} className="mt-1" style={{ color: 'var(--cc-ink-soft)' }}>
                      <span className="font-semibold">{t.role === 'patient' ? 'Patient' : 'Heather'}:</span> {t.text}
                    </p>
                  ))}
                  {item.facts.map((f) => (
                    <p key={f.id} className="mt-1" style={{ color: 'var(--cc-ink-soft)' }}>
                      <span className="font-semibold">From the chart:</span> {f.text}
                    </p>
                  ))}
                  {item.turns.length === 0 && item.facts.length === 0 && (
                    <p className="mt-1" style={{ color: 'var(--cc-red)' }}>
                      No source found for this line.
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {mode === 'dismiss' && (
        <div className="mt-3 flex flex-col gap-2">
          <label className="text-[13px] font-semibold" style={{ color: 'var(--cc-ink)' }} htmlFor={`summary-reason-${summary.id}`}>
            Why not send it?
          </label>
          <select
            id={`summary-reason-${summary.id}`}
            className="rounded-xl p-2 text-sm"
            style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
            value={reason}
            onChange={(e) => setReason(e.target.value as DismissReason)}
          >
            {DISMISS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <input
            className="rounded-xl p-2 text-sm"
            style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
            placeholder="Note for the team (optional)"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      )}

      {error && (
        <p className="mt-3 text-sm" role="alert" style={{ color: 'var(--cc-red)' }}>
          {error}
        </p>
      )}

      {reviewable && (
        <div className="mt-4 flex flex-wrap gap-2">
          {mode === 'view' && (
            <>
              <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" disabled={busy} onClick={() => run(() => approvePatientSummary(summary.id))}>
                <Check size={14} aria-hidden /> Approve and send
              </button>
              <button
                type="button"
                className="cc-btn cc-btn--sm"
                disabled={busy}
                onClick={() => {
                  setDraft(summary.text ?? '');
                  setMode('edit');
                }}
              >
                <Pencil size={14} aria-hidden /> Edit
              </button>
              <button type="button" className="cc-btn cc-btn--sm" disabled={busy} onClick={() => setMode('dismiss')}>
                <X size={14} aria-hidden /> Don't send
              </button>
            </>
          )}
          {mode === 'edit' && (
            <>
              <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" disabled={busy || !draft.trim()} onClick={() => run(() => approvePatientSummary(summary.id, { text: draft }))}>
                <MessageSquareText size={14} aria-hidden /> Save and send
              </button>
              <button type="button" className="cc-btn cc-btn--sm" disabled={busy} onClick={() => setMode('view')}>
                Cancel
              </button>
            </>
          )}
          {mode === 'dismiss' && (
            <>
              <button
                type="button"
                className="cc-btn cc-btn--danger cc-btn--sm"
                disabled={busy}
                onClick={() => run(() => dismissPatientSummary(summary.id, { reason, ...(note.trim() ? { note: note.trim() } : {}) }))}
              >
                Don't send
              </button>
              <button type="button" className="cc-btn cc-btn--sm" disabled={busy} onClick={() => setMode('view')}>
                Cancel
              </button>
            </>
          )}
        </div>
      )}
    </article>
  );
}
