import { useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, LoaderCircle, X } from 'lucide-react';
import type { Patient } from '../api';
import { sendEmailToPatient } from '../api';

interface SendEmailModalProps {
  patient: Patient;
  onClose: () => void;
  onSend: () => void;
}

export default function SendEmailModal({ patient, onClose, onSend }: SendEmailModalProps) {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emailSent, setEmailSent] = useState(false);
  const [providerMessageId, setProviderMessageId] = useState<string | null>(null);

  const signedInUser = (() => {
    try {
      const rawUser = localStorage.getItem('user');
      if (!rawUser) return null;
      return JSON.parse(rawUser) as { name?: string; email?: string };
    } catch {
      return null;
    }
  })();

  const senderDisplay = signedInUser?.name?.trim() || signedInUser?.email?.trim() || 'Signed-in user';
  const patientName =
    patient.firstName && patient.lastName
      ? `${patient.firstName} ${patient.lastName}`
      : patient.firstName || patient.lastName || 'this patient';

  const handleSend = async () => {
    try {
      setLoading(true);
      setError(null);

      const result = await sendEmailToPatient(patient.id, subject, body);
      setProviderMessageId(result.messageId || result.message?.providerMessageId || null);
      setEmailSent(true);
      onSend();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send email');
    } finally {
      setLoading(false);
    }
  };

  // MedComm modal system (shared with the patient dialogs). Portaled to <body>
  // so it is not scaled/anchored by `.app-content-zoom`.
  const labelClass = 'mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]';
  const fieldClass = 'block w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)] disabled:bg-gray-50 disabled:text-[var(--cc-ink-soft)]';
  const rowLabel = 'text-[13px] font-semibold text-[var(--cc-ink-soft)]';
  const rowValue = 'min-w-0 break-words text-sm font-medium text-[var(--cc-slate)]';

  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="send-email-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <h3 id="send-email-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">Send Email</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
          >
            <X size={18} />
          </button>
        </div>

        {!emailSent ? (
          <>
            <div className="cc-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
              <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                <dl className="grid grid-cols-[88px_1fr] gap-x-3 gap-y-2">
                  <dt className={rowLabel}>Patient</dt>
                  <dd className={rowValue}>{patientName}</dd>
                  <dt className={rowLabel}>Email</dt>
                  <dd className={rowValue}>{patient.email || 'No email on file'}</dd>
                  <dt className={rowLabel}>Sending as</dt>
                  <dd className={rowValue}>{senderDisplay}</dd>
                </dl>
                <p className="mt-3 text-[13px] leading-snug text-[var(--cc-ink-soft)]">
                  The email is delivered from the configured MedComm sender address and logged to the patient record.
                </p>
              </div>

              <div>
                <label htmlFor="emailSubject" className={labelClass}>
                  Subject
                </label>
                <input
                  id="emailSubject"
                  type="text"
                  value={subject}
                  onChange={(event) => setSubject(event.target.value)}
                  className={`${fieldClass} h-10`}
                  placeholder="Appointment follow-up"
                  disabled={loading}
                />
              </div>

              <div>
                <label htmlFor="emailBody" className={labelClass}>
                  Message
                </label>
                <textarea
                  id="emailBody"
                  value={body}
                  onChange={(event) => setBody(event.target.value)}
                  className={`${fieldClass} resize-y py-2.5 leading-relaxed`}
                  placeholder="Write your email to the patient."
                  rows={7}
                  disabled={loading}
                />
              </div>

              {error && (
                <div className="cc-banner cc-banner--error" role="alert">{error}</div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
              <button type="button" onClick={onClose} disabled={loading} className="cc-btn min-h-[40px]">
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSend}
                disabled={loading || !patient.email || !subject.trim() || !body.trim()}
                className="cc-btn cc-btn--primary min-h-[40px]"
              >
                {loading && <LoaderCircle className="animate-spin" size={15} />}
                {loading ? 'Sending…' : 'Send Email'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="cc-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-6">
              <div className="flex flex-col items-center text-center">
                <span className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--cc-green-bg)] text-[var(--cc-green)]">
                  <CheckCircle2 size={28} />
                </span>
                <h4 className="mt-3 text-base font-semibold text-[var(--cc-slate)]">Email Sent</h4>
                <p className="mt-1 text-sm text-[var(--cc-ink-soft)]">
                  Your email to {patientName} has been delivered for processing.
                </p>
              </div>

              {providerMessageId && (
                <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                  <p className="mb-1 text-[13px] font-semibold text-[var(--cc-ink-soft)]">Provider message ID</p>
                  <p className="break-all text-[13px] tabular-nums text-[var(--cc-slate)]">{providerMessageId}</p>
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
              <button type="button" onClick={onClose} className="cc-btn cc-btn--primary min-h-[40px]">
                Close
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  );
}
