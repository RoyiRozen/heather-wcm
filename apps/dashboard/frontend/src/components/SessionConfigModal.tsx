import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardList, FileText, X } from 'lucide-react';
import { Spinner } from './command-center/primitives';
import { getProtocolTemplates, type ProtocolTemplate } from '../api';

// Only these protocol preset keys are allowed in the playground
const ALLOWED_PROTOCOL_PRESET_KEYS = new Set([
  'ctp_visit_confirm_day_before',   // CTP Home Visit
  'ctp_lab_order_immediate',        // CTP Labs
  'ctp_symptom_followup',           // HF Post-Discharge Day 3 Call
]);

interface SessionConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (config: { patientContext?: string; protocol?: string }) => void;
  patientName?: string;
}

export default function SessionConfigModal({
  isOpen,
  onClose,
  onConfirm,
  patientName,
}: SessionConfigModalProps) {
  const [patientContext, setPatientContext] = useState('');
  const [protocol, setProtocol] = useState('');
  const [useExistingProtocol, setUseExistingProtocol] = useState(true);
  const [protocols, setProtocols] = useState<ProtocolTemplate[]>([]);
  const [isLoadingProtocols, setIsLoadingProtocols] = useState(true);

  // Fetch protocols on mount
  useEffect(() => {
    if (isOpen) {
      loadProtocols();
    }
  }, [isOpen]);

  const loadProtocols = async () => {
    try {
      setIsLoadingProtocols(true);
      const data = await getProtocolTemplates();
      // Combine presets and custom, then filter to only allowed protocols
      const allProtocols = [...data.presets, ...data.custom];
      const filtered = allProtocols.filter(
        (p) => p.presetKey && ALLOWED_PROTOCOL_PRESET_KEYS.has(p.presetKey)
      );
      setProtocols(filtered);
    } catch (err) {
      console.error('Failed to load protocols:', err);
    } finally {
      setIsLoadingProtocols(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onConfirm({
      patientContext: patientContext.trim() || undefined,
      protocol: protocol.trim() || undefined,
    });
    // Reset form
    setPatientContext('');
    setProtocol('');
    setUseExistingProtocol(true);
  };

  const handleCancel = () => {
    // Reset form
    setPatientContext('');
    setProtocol('');
    setUseExistingProtocol(true);
    onClose();
  };

  if (!isOpen) return null;

  // MedComm modal system (shared with the patient dialogs): slate backdrop +
  // blur, 20px white panel, title + X header, scrolling body, ghost → primary
  // footer. Portaled to <body> so `.app-content-zoom` does not scale/anchor it.
  const labelClass = 'text-[13px] font-semibold text-[var(--cc-slate)]';
  const optionalClass = 'text-[13px] font-normal text-[var(--cc-ink-soft)]';
  const helpClass = 'mt-1.5 text-[13px] leading-snug text-[var(--cc-ink-soft)]';
  const fieldClass = 'block w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)]';
  const iconChip = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]';
  const segmentClass = (active: boolean) =>
    `min-h-[36px] flex-1 rounded-[8px] px-4 text-sm font-semibold transition-colors ${
      active ? 'bg-[var(--cc-slate)] text-white' : 'text-[var(--cc-ink-soft)] hover:text-[var(--cc-slate)]'
    }`;

  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="session-config-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <div className="min-w-0">
            <h3 id="session-config-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">Session Configuration</h3>
            <p className="mt-0.5 text-[13px] leading-snug text-[var(--cc-ink-soft)]">
              {patientName ? `Starting session with ${patientName}` : 'Configure your session'}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="cc-scroll min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {/* Patient Context Section */}
          <div>
            <label className="mb-2 flex items-center gap-2.5">
              <span className={`${iconChip} bg-[var(--cc-red-bg)] text-[var(--cc-red)]`}>
                <FileText size={16} />
              </span>
              <span className={labelClass}>Patient Context</span>
              <span className={optionalClass}>(Optional)</span>
            </label>
            <textarea
              value={patientContext}
              onChange={(e) => setPatientContext(e.target.value)}
              placeholder="You have been experiencing increased shortness of breath. You are worried about your upcoming appointment..."
              rows={4}
              className={`${fieldClass} resize-none py-2.5 leading-relaxed`}
            />
            <p className={helpClass}>
              This context shapes how the patient agent behaves and responds during the session.
            </p>
          </div>

          {/* Protocol Selection Section */}
          <div>
            <label className="mb-2 flex items-center gap-2.5">
              <span className={`${iconChip} bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deep)]`}>
                <ClipboardList size={16} />
              </span>
              <span className={labelClass}>Protocol</span>
              <span className={optionalClass}>(Optional)</span>
            </label>

            {/* Toggle between existing and custom */}
            <div className="mb-3 flex gap-1 rounded-[12px] border border-[var(--cc-line)] bg-gray-50 p-1">
              <button
                type="button"
                aria-pressed={useExistingProtocol}
                onClick={() => {
                  setUseExistingProtocol(true);
                  setProtocol('');
                }}
                className={segmentClass(useExistingProtocol)}
              >
                Select Existing
              </button>
              <button
                type="button"
                aria-pressed={!useExistingProtocol}
                onClick={() => {
                  setUseExistingProtocol(false);
                  setProtocol('');
                }}
                className={segmentClass(!useExistingProtocol)}
              >
                Custom Text
              </button>
            </div>

            {useExistingProtocol ? (
              <div>
                {isLoadingProtocols ? (
                  <Spinner />
                ) : protocols.length > 0 ? (
                  <select
                    value={protocol}
                    onChange={(e) => setProtocol(e.target.value)}
                    className={`${fieldClass} h-10`}
                  >
                    <option value="">-- Select a protocol --</option>
                    {protocols.map((p) => (
                      <option key={p.id} value={p.name}>
                        {p.name} {p.type === 'preset' ? '(Preset)' : '(Custom)'}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="cc-empty !py-8">
                    <ClipboardList size={24} />
                    <strong>No protocols available</strong>
                    <button
                      type="button"
                      onClick={() => setUseExistingProtocol(false)}
                      className="text-sm font-semibold text-[var(--cc-sky-deep)] hover:underline"
                    >
                      Use custom text instead
                    </button>
                  </div>
                )}
                {protocols.length > 0 && protocol && (
                  <p className={helpClass}>
                    Selected protocol: <span className="font-semibold text-[var(--cc-slate)]">{protocol}</span>
                  </p>
                )}
              </div>
            ) : (
              <div>
                <input
                  type="text"
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value)}
                  placeholder="Enter custom protocol name or instructions..."
                  className={`${fieldClass} h-10`}
                />
                <p className={helpClass}>
                  Enter a custom protocol name or special instructions for this session.
                </p>
              </div>
            )}
          </div>
        </form>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
          <button
            type="button"
            onClick={handleCancel}
            className="cc-btn min-h-[40px]"
          >
            Cancel
          </button>
          <button
            type="submit"
            onClick={handleSubmit}
            className="cc-btn cc-btn--primary min-h-[40px]"
          >
            Start Session
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
