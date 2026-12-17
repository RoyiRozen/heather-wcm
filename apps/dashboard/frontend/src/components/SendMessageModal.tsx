/**
 * SendMessageModal Component
 * Confirmation modal for autonomous AI messaging
 */

import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, LoaderCircle, X } from 'lucide-react';
import type { Patient } from '../api';
import { useI18n } from '../lib/i18n';
import { useTelephony } from '../lib/telephony';

interface SendMessageModalProps {
  patient: Patient;
  onClose: () => void;
  onSend: (sessionId?: string) => void;
}

export default function SendMessageModal({
  patient,
  onClose,
  onSend,
}: SendMessageModalProps) {
  const [loading, setLoading] = useState(false);
  // Phone off for this site (TELEPHONY=off, WCM Phase I).
  const telephony = useTelephony();
  const [error, setError] = useState<string | null>(null);
  const [outreachStarted, setOutreachStarted] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const { t } = useI18n();

  const handleStartOutreach = async () => {
    try {
      console.log('[SendMessageModal] Starting outreach for patient:', patient.id);
      setLoading(true);
      setError(null);

      // Call the actual API to start autonomous messaging
      const { startAutonomousMessage } = await import('../api');
      console.log('[SendMessageModal] Calling startAutonomousMessage API...');
      const result = await startAutonomousMessage(patient.id);
      console.log('[SendMessageModal] API call successful, result:', result);

      setSessionId(result.sessionId);
      setOutreachStarted(true);
      onSend(result.sessionId);
    } catch (err) {
      console.error('[SendMessageModal] Error starting outreach:', err);
      setError(err instanceof Error ? err.message : 'Failed to start outreach');
    } finally {
      setLoading(false);
    }
  };

  const handleClose = () => {
    onClose();
  };

  const patientName =
    patient.firstName && patient.lastName
      ? `${patient.firstName} ${patient.lastName}`
      : patient.firstName || patient.lastName || 'this patient';

  // MedComm modal system (shared with the patient dialogs): slate backdrop +
  // blur, 20px panel, title + X header, scrolling body, ghost → primary footer.
  // Portaled to <body> so it is not scaled/anchored by `.app-content-zoom`.
  const rowLabel = 'text-[13px] font-semibold text-[var(--cc-ink-soft)]';
  const rowValue = 'min-w-0 break-words text-sm font-medium text-[var(--cc-slate)]';

  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="send-message-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <h3 id="send-message-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">
            Start SMS Outreach
          </h3>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
          >
            <X size={18} />
          </button>
        </div>

        {!outreachStarted ? (
          <>
            <div className="cc-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
              <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                <dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-2">
                  <dt className={rowLabel}>Patient</dt>
                  <dd className={rowValue}>{patientName}</dd>
                  <dt className={rowLabel}>Phone</dt>
                  <dd className={`${rowValue} tabular-nums`}>{patient.phone}</dd>
                </dl>
                <p className="mt-3 text-[13px] leading-snug text-[var(--cc-ink-soft)]">
                  This keeps the existing autonomous SMS behavior from the Patients list.
                </p>
              </div>

              <p className="text-sm leading-relaxed text-[var(--cc-ink)]">
                {t('message.confirm', { name: patientName })}
              </p>

              {error && (
                <div className="cc-banner cc-banner--error" role="alert">{error}</div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
              {telephony.off && (
                <p className="mr-auto text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  {telephony.reason}
                </p>
              )}
              <button
                type="button"
                onClick={handleClose}
                disabled={loading}
                className="cc-btn min-h-[40px]"
              >
                {t('message.cancel')}
              </button>
              <button
                type="button"
                onClick={handleStartOutreach}
                disabled={loading || telephony.off}
                className="cc-btn cc-btn--primary min-h-[40px]"
              >
                {loading ? (
                  <>
                    <LoaderCircle className="animate-spin" size={15} />
                    Starting...
                  </>
                ) : (
                  t('message.start')
                )}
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
                <h4 className="mt-3 text-base font-semibold text-[var(--cc-slate)]">
                  Outreach Started!
                </h4>
                <p className="mt-1 text-sm text-[var(--cc-ink-soft)]">
                  The AI agent is now communicating with {patientName}.
                </p>
              </div>

              {sessionId && (
                <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                  <p className="mb-1 text-[13px] font-semibold text-[var(--cc-ink-soft)]">Session ID</p>
                  <p className="break-all text-[13px] tabular-nums text-[var(--cc-slate)]">{sessionId}</p>
                </div>
              )}

              <div className="cc-banner cc-banner--info">
                The conversation will continue automatically. You can view the live stream
                or check the patient's message history for updates.
              </div>
            </div>

            <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
              <button type="button" onClick={handleClose} className="cc-btn cc-btn--primary min-h-[40px]">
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
