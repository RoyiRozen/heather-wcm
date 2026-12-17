/**
 * InitiateCallModal Component
 * Modal for initiating AI-driven outbound calls
 */

import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, LoaderCircle, Phone, X } from 'lucide-react';
import type {
  Patient,
  ProductionCallEscalationMode,
  ProductionCallNoiseReduction,
} from '../api';
import { initiateCall } from '../api';
import { shouldThrottleCall, clearCallThrottle } from '../lib/callGuard';
import { useTelephony } from '../lib/telephony';

interface InitiateCallModalProps {
  patient: Patient;
  onClose: () => void;
  onInitiate: (callSid: string, callRecordId: string) => void;
}

export default function InitiateCallModal({
  patient,
  onClose,
  onInitiate,
}: InitiateCallModalProps) {
  const [callGuidance, setCallGuidance] = useState('');
  const [heatherEscalationMode, setHeatherEscalationMode] =
    useState<ProductionCallEscalationMode>('assistant_tools');
  const [noiseReduction, setNoiseReduction] =
    useState<ProductionCallNoiseReduction>('far_field');
  const [loading, setLoading] = useState(false);
  // Phone off for this site (TELEPHONY=off, WCM Phase I).
  const telephony = useTelephony();
  const [error, setError] = useState<string | null>(null);
  const [callInitiated, setCallInitiated] = useState(false);
  const [callInfo, setCallInfo] = useState<{
    callSid: string;
    status: string;
    callRecordId: string;
    heatherEscalationMode?: ProductionCallEscalationMode;
    noiseReduction?: ProductionCallNoiseReduction;
  } | null>(null);
  const signedInUser = (() => {
    try {
      const rawUser = localStorage.getItem('user');
      if (!rawUser) return null;
      return JSON.parse(rawUser) as { name?: string; email?: string };
    } catch {
      return null;
    }
  })();
  const initiatedBy = signedInUser?.name?.trim() || signedInUser?.email?.trim() || 'Signed-in user';

  const handleInitiate = async () => {
    try {
      setLoading(true);
      setError(null);

      if (shouldThrottleCall(patient.id)) {
        setError('A call was recently initiated for this patient. Please wait a moment.');
        setLoading(false);
        return;
      }

      const result = await initiateCall(patient.id, initiatedBy, callGuidance, undefined, {
        heatherEscalationMode,
        noiseReduction,
      });

      setCallInfo({
        callSid: result.callSid,
        status: result.status,
        callRecordId: result.callRecordId,
        heatherEscalationMode: result.heatherEscalationMode,
        noiseReduction: result.noiseReduction,
      });
      setCallInitiated(true);
      onInitiate(result.callSid, result.callRecordId);
    } catch (err) {
      clearCallThrottle(patient.id);
      setError(err instanceof Error ? err.message : 'Failed to initiate call');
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

  // MedComm modal system (shared with the patient dialogs). Portaled to <body>
  // so it is not scaled/anchored by `.app-content-zoom`.
  const labelClass = 'mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]';
  const helpClass = 'mt-1.5 text-[13px] leading-snug text-[var(--cc-ink-soft)]';
  const rowLabel = 'text-[13px] font-semibold text-[var(--cc-ink-soft)]';
  const rowValue = 'min-w-0 break-words text-sm font-medium text-[var(--cc-slate)]';
  // Segmented option tile. Selection = single Sky outline + pale Sky fill.
  const optionButtonClass = (selected: boolean) =>
    `min-h-[56px] flex-1 rounded-[12px] border px-3 py-2 text-left transition-colors disabled:opacity-50 ${
      selected
        ? 'border-[var(--cc-sky-deep)] bg-[var(--cc-sky-bg)] shadow-[inset_0_0_0_1px_var(--cc-sky-deep)]'
        : 'border-[var(--cc-line-strong)] bg-white hover:border-[var(--cc-sky-deep)]'
    }`;
  const optionTitle = 'block text-sm font-semibold text-[var(--cc-slate)]';
  const optionHint = 'block text-[13px] text-[var(--cc-ink-soft)]';

  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="initiate-call-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <h3 id="initiate-call-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">
            Initiate AI-Driven Call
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

        {!callInitiated ? (
          <>
            <div className="cc-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
              <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                <dl className="grid grid-cols-[88px_1fr] gap-x-3 gap-y-2">
                  <dt className={rowLabel}>Patient</dt>
                  <dd className={rowValue}>{patientName}</dd>
                  <dt className={rowLabel}>Phone</dt>
                  <dd className={`${rowValue} tabular-nums`}>{patient.phone}</dd>
                  <dt className={rowLabel}>Initiated by</dt>
                  <dd className={rowValue}>{initiatedBy}</dd>
                </dl>
              </div>

              <div>
                <label htmlFor="callGuidance" className={labelClass}>
                  Call guidance (optional)
                </label>
                <textarea
                  id="callGuidance"
                  value={callGuidance}
                  onChange={(e) => setCallGuidance(e.target.value)}
                  className="block w-full resize-y rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm leading-relaxed text-[var(--cc-ink)] disabled:bg-gray-50"
                  placeholder='E.g., "Focus on medications, care plan, and encouragement"'
                  rows={3}
                  disabled={loading}
                />
                <p className={helpClass}>
                  This will guide the AI on what to prioritize during this specific call.
                </p>
              </div>

              <div>
                <p className={labelClass}>Escalation mode</p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={loading}
                    aria-pressed={heatherEscalationMode === 'triage_tool'}
                    onClick={() => setHeatherEscalationMode('triage_tool')}
                    className={optionButtonClass(heatherEscalationMode === 'triage_tool')}
                  >
                    <span className={optionTitle}>Guided triage</span>
                    <span className={optionHint}>Use triage_escalation</span>
                  </button>
                  <button
                    type="button"
                    disabled={loading}
                    aria-pressed={heatherEscalationMode === 'assistant_tools'}
                    onClick={() => setHeatherEscalationMode('assistant_tools')}
                    className={optionButtonClass(heatherEscalationMode === 'assistant_tools')}
                  >
                    <span className={optionTitle}>Direct create</span>
                    <span className={optionHint}>Use create_escalation</span>
                  </button>
                </div>
              </div>

              <div>
                <p className={labelClass}>Noise reduction</p>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    ['far_field', 'Far field', 'Speaker audio'] as const,
                    ['near_field', 'Near field', 'Close mic'] as const,
                    ['off', 'Off', 'No suppression'] as const,
                  ].map(([value, label, hint]) => (
                    <button
                      key={value}
                      type="button"
                      disabled={loading}
                      aria-pressed={noiseReduction === value}
                      onClick={() => setNoiseReduction(value)}
                      className={optionButtonClass(noiseReduction === value)}
                    >
                      <span className={optionTitle}>{label}</span>
                      <span className={optionHint}>{hint}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="cc-banner cc-banner--info">
                <p>
                  <strong>Note:</strong> The AI will call <strong>{patient.phone}</strong>{' '}
                  and conduct an automated conversation with {patientName}, monitoring
                  symptoms, weight, and medication adherence. Escalations will be triggered
                  automatically if needed.
                </p>
              </div>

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
              <button type="button" onClick={handleClose} disabled={loading} className="cc-btn min-h-[40px]">
                Cancel
              </button>
              <button
                type="button"
                onClick={handleInitiate}
                disabled={loading || telephony.off}
                className="cc-btn cc-btn--primary min-h-[40px]"
              >
                {loading ? (
                  <>
                    <LoaderCircle className="animate-spin" size={15} />
                    Initiating...
                  </>
                ) : (
                  <>
                    <Phone size={15} />
                    Start Call
                  </>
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
                  Call Initiated Successfully!
                </h4>
                <p className="mt-1 text-sm text-[var(--cc-ink-soft)]">
                  Calling {patientName} at {patient.phone}
                </p>
              </div>

              {callInfo && (
                <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                  <dl className="grid grid-cols-[88px_1fr] items-center gap-x-3 gap-y-2">
                    <dt className={rowLabel}>Call SID</dt>
                    <dd className={`${rowValue} break-all tabular-nums`}>{callInfo.callSid}</dd>
                    <dt className={rowLabel}>Status</dt>
                    <dd>
                      <span className="inline-flex items-center rounded-full bg-[var(--cc-amber-bg)] px-2.5 py-0.5 text-xs font-semibold text-[#774f2f]">
                        {callInfo.status}
                      </span>
                    </dd>
                    <dt className={rowLabel}>Escalation</dt>
                    <dd className={rowValue}>
                      {callInfo.heatherEscalationMode === 'assistant_tools'
                        ? 'Direct create'
                        : 'Guided triage'}
                    </dd>
                    <dt className={rowLabel}>Noise</dt>
                    <dd className={rowValue}>
                      {callInfo.noiseReduction === 'near_field'
                        ? 'Near field'
                        : callInfo.noiseReduction === 'off'
                          ? 'Off'
                          : 'Far field'}
                    </dd>
                  </dl>
                </div>
              )}

              <div className="cc-banner cc-banner--info">
                The call status will update in real-time. You can close this dialog and
                monitor progress from the patient list or patient detail page.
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
