/**
 * TouchpointEditorModal
 * Modal for editing a patient's protocol touchpoints (scheduled interactions).
 * Allows adding, removing, and modifying touchpoints for a specific patient's protocol instance.
 */

import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { CalendarClock, Plus, Trash2, X } from 'lucide-react';
import { Spinner } from './command-center/primitives';
import {
  getPatientProtocols,
  addTouchpointToProtocol,
  updateTouchpoint,
  deleteTouchpoint,
  type PatientProtocol,
  type ScheduledProtocolTouchpoint,
} from '../api';

interface TouchpointEditorModalProps {
  patientId: string;
  patientName: string;
  onClose: () => void;
  onUpdated?: () => void;
}

interface EditableTouchpoint {
  id: string;
  channel: 'call' | 'sms';
  scheduledAt: string;
  purpose: string;
  status: string;
  isNew?: boolean;
}

export default function TouchpointEditorModal({
  patientId,
  patientName,
  onClose,
  onUpdated,
}: TouchpointEditorModalProps) {
  const [protocol, setProtocol] = useState<PatientProtocol | null>(null);
  const [touchpoints, setTouchpoints] = useState<EditableTouchpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    loadProtocol();
  }, [patientId]);

  const loadProtocol = async () => {
    try {
      setLoading(true);
      setError(null);
      const protocols = await getPatientProtocols(patientId);
      const active = protocols.find(p => p.status === 'active');

      if (!active) {
        setError('No active protocol found for this patient.');
        setLoading(false);
        return;
      }

      setProtocol(active);

      const editable: EditableTouchpoint[] = (active.touchpoints || [])
        .filter(tp => tp.status === 'pending')
        .map(tp => ({
          id: tp.id,
          channel: tp.channel || 'call',
          scheduledAt: tp.scheduledAt,
          purpose: tp.purpose || '',
          status: tp.status,
        }));

      setTouchpoints(editable);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load protocol');
    } finally {
      setLoading(false);
    }
  };

  const handleAddTouchpoint = async () => {
    if (!protocol) return;

    try {
      setSaving(true);
      setError(null);

      // Default to tomorrow at 9:00 AM
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(9, 0, 0, 0);

      const result = await addTouchpointToProtocol(protocol.id, {
        channel: 'call',
        scheduledAt: tomorrow.toISOString(),
        purpose: 'follow_up',
      });

      if (result.success && result.touchpoint) {
        setTouchpoints(prev => [
          ...prev,
          {
            id: result.touchpoint.id,
            channel: result.touchpoint.channel || 'call',
            scheduledAt: result.touchpoint.scheduledAt,
            purpose: result.touchpoint.purpose || 'follow_up',
            status: 'pending',
          },
        ]);
        setSuccessMessage('Interaction added');
        setTimeout(() => setSuccessMessage(null), 2000);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add interaction');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTouchpoint = async (touchpointId: string) => {
    try {
      setSaving(true);
      setError(null);
      await deleteTouchpoint(touchpointId);
      setTouchpoints(prev => prev.filter(tp => tp.id !== touchpointId));
      setSuccessMessage('Interaction removed');
      setTimeout(() => setSuccessMessage(null), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove interaction');
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateTouchpoint = async (
    touchpointId: string,
    field: 'channel' | 'scheduledAt' | 'purpose',
    value: string
  ) => {
    // Update local state immediately
    setTouchpoints(prev =>
      prev.map(tp =>
        tp.id === touchpointId ? { ...tp, [field === 'purpose' ? 'purpose' : field]: value } : tp
      )
    );

    // Debounced save to API
    try {
      const updateData: Record<string, string> = {};
      if (field === 'channel') updateData.channel = value;
      if (field === 'scheduledAt') updateData.scheduledAt = new Date(value).toISOString();

      if (Object.keys(updateData).length > 0) {
        await updateTouchpoint(touchpointId, updateData);
      }
    } catch (err) {
      console.error('Failed to update touchpoint:', err);
    }
  };

  const formatDateForInput = (isoString: string): string => {
    try {
      const date = new Date(isoString);
      // Format as YYYY-MM-DDTHH:MM for datetime-local input
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      const hours = String(date.getHours()).padStart(2, '0');
      const minutes = String(date.getMinutes()).padStart(2, '0');
      return `${year}-${month}-${day}T${hours}:${minutes}`;
    } catch {
      return '';
    }
  };

  // Same modal chrome + field system as the other patient dialogs.
  const labelClass = 'mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]';
  const inputClass = 'h-10 w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)]';
  const segmentClass = (active: boolean) =>
    `flex-1 px-3 text-[13px] font-semibold transition-colors ${
      active
        ? 'bg-[var(--cc-slate)] text-white'
        : 'bg-white text-[var(--cc-ink-soft)] hover:bg-[var(--cc-sky-bg)]'
    }`;

  const modal = (
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="touchpoint-editor-title"
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <div className="min-w-0">
            <h2 id="touchpoint-editor-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">Edit Protocol Interactions</h2>
            <p className="mt-0.5 truncate text-[13px] text-[var(--cc-ink-soft)]">{patientName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
          >
            <X size={18} />
          </button>
        </div>

        {/* Content */}
        <div className="cc-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {loading ? (
            <Spinner />
          ) : error && !protocol ? (
            <div className="cc-banner cc-banner--error" role="alert">{error}</div>
          ) : (
            <>
              {/* Protocol info */}
              {protocol?.template && (
                <div className="mb-5 rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
                  <p className="text-sm font-semibold text-[var(--cc-slate)]">{protocol.template.name}</p>
                  {protocol.template.description && (
                    <p className="mt-1 text-[13px] leading-snug text-[var(--cc-ink-soft)]">{protocol.template.description}</p>
                  )}
                </div>
              )}

              {/* Interactions header */}
              <div className="mb-4 flex items-center justify-between gap-3">
                <h3 className="cc-eyebrow">
                  Interactions ({touchpoints.length})
                </h3>
                <button
                  type="button"
                  onClick={handleAddTouchpoint}
                  disabled={saving}
                  className="cc-btn cc-btn--sm min-h-[36px]"
                >
                  <Plus size={14} /> Add Interaction
                </button>
              </div>

              {/* Error/Success messages */}
              {error && (
                <div className="cc-banner cc-banner--error mb-4" role="alert">{error}</div>
              )}
              {successMessage && (
                <div className="cc-banner cc-banner--ok mb-4" role="status">{successMessage}</div>
              )}

              {/* Touchpoint list */}
              {touchpoints.length === 0 ? (
                <div className="cc-empty">
                  <CalendarClock size={24} />
                  <strong>No pending interactions</strong>
                  <span>Click "+ Add Interaction" to create one.</span>
                </div>
              ) : (
                <div className="space-y-3">
                  {touchpoints.map((tp, index) => (
                    <div
                      key={tp.id}
                      className="rounded-[14px] border border-[var(--cc-line)] bg-white p-4"
                    >
                      <div className="flex items-center justify-between mb-3">
                        <span className="cc-eyebrow">
                          Step {index + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleDeleteTouchpoint(tp.id)}
                          disabled={saving}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-[10px] text-[var(--cc-red)] transition-colors hover:bg-[var(--cc-red-bg)] disabled:opacity-50"
                          title="Remove interaction"
                          aria-label={`Remove interaction ${index + 1}`}
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>

                      <div className="grid grid-cols-1 gap-3 md:grid-cols-[150px_minmax(0,1.4fr)_minmax(0,1fr)]">
                        {/* Channel toggle */}
                        <div>
                          <label className={labelClass}>Channel</label>
                          <div className="flex h-10 overflow-hidden rounded-[10px] border border-[var(--cc-line-strong)]">
                            <button
                              type="button"
                              onClick={() => handleUpdateTouchpoint(tp.id, 'channel', 'sms')}
                              aria-pressed={tp.channel === 'sms'}
                              className={segmentClass(tp.channel === 'sms')}
                            >
                              SMS
                            </button>
                            <button
                              type="button"
                              onClick={() => handleUpdateTouchpoint(tp.id, 'channel', 'call')}
                              aria-pressed={tp.channel === 'call'}
                              className={segmentClass(tp.channel === 'call')}
                            >
                              Call
                            </button>
                          </div>
                        </div>

                        {/* Date/Time */}
                        <div>
                          <label className={labelClass}>Date & Time</label>
                          <input
                            type="datetime-local"
                            value={formatDateForInput(tp.scheduledAt)}
                            onChange={e => handleUpdateTouchpoint(tp.id, 'scheduledAt', e.target.value)}
                            className={inputClass}
                          />
                        </div>

                        {/* Purpose/Topic */}
                        <div>
                          <label className={labelClass}>Topic</label>
                          <select
                            value={tp.purpose}
                            onChange={e => handleUpdateTouchpoint(tp.id, 'purpose', e.target.value)}
                            className={inputClass}
                          >
                            <option value="follow_up">Follow-up</option>
                            <option value="symptom_check">Symptom Check</option>
                            <option value="medication_review">Medication Review</option>
                            <option value="weight_check">Weight Check</option>
                            <option value="education">Education</option>
                            <option value="wellbeing_check">Wellbeing Check</option>
                            <option value="appointment_reminder">Appointment Reminder</option>
                            <option value="lab_order_outreach">Lab Order</option>
                            <option value="custom">Custom</option>
                          </select>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
          <button
            onClick={() => {
              onUpdated?.();
              onClose();
            }}
            type="button"
            className="cc-btn cc-btn--primary min-h-[40px]"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
