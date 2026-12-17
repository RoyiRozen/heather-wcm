import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, Check, FlaskConical, LoaderCircle, X } from 'lucide-react';
import type { Patient, ProtocolTemplate, PatientAppointmentForProtocol } from '../../api';
import { api, assignProtocolToPatient } from '../../api';
import { toast } from 'sonner';

interface ScheduleEngagementModalProps {
  patient: Patient;
  onClose: () => void;
  onScheduled: () => void;
  presets?: EngagementPreset[];
  defaultPresetId?: string;
  defaultRecurrence?: Recurrence;
  onSchedule?: (input: {
    presetId: EngagementPreset['id'];
    recurrence: Recurrence;
    startAt: string;
    notes?: string;
    channel: ActionType;
    // Anchor fields for CTP protocols
    anchorType?: string;
    anchorDate?: string;
    anchorConfirmed?: boolean;
  }) => Promise<void>;
}

export type Recurrence = 'daily' | 'twice_weekly' | 'weekly';
export type ActionType = 'message' | 'call';

export interface EngagementPreset {
  id: string;
  label: string;
  summary: string;
  channel: ActionType;
  defaultTimeOfDay?: string;
  topic?: string;
  template?: string;
  presetKey?: string; // For protocol type detection
}

// Default presets removed - presets must now be passed from parent components
// This ensures the modal uses API-loaded protocol templates instead of hardcoded values

const recurrenceOptions: { value: Recurrence; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'twice_weekly', label: 'Twice a week' },
  { value: 'weekly', label: 'Weekly' },
];

export default function ScheduleEngagementModal({
  patient,
  onClose,
  onScheduled,
  presets = [],
  defaultPresetId,
  defaultRecurrence = 'weekly',
  onSchedule,
}: ScheduleEngagementModalProps) {
  const [selectedPresetId, setSelectedPresetId] = useState<string>(defaultPresetId || presets[0]?.id);
  const [startAt, setStartAt] = useState<string>(() => {
    const oneHourFromNow = new Date(Date.now() + 60 * 60 * 1000);
    return oneHourFromNow.toISOString().slice(0, 16);
  });
  const [recurrence, setRecurrence] = useState<Recurrence>(defaultRecurrence);
  const [language, setLanguage] = useState<'en' | 'es'>(
    (patient.language === 'es' ? 'es' : 'en') as 'en' | 'es'
  );
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  // Anchor-based scheduling state (for CTP protocols)
  const [appointments, setAppointments] = useState<PatientAppointmentForProtocol[]>([]);
  const [loadingAppointments, setLoadingAppointments] = useState(false);
  const [selectedAppointmentId, setSelectedAppointmentId] = useState<string | null>(null);
  const [anchorDate, setAnchorDate] = useState<string>('');
  const [anchorConfirmed, setAnchorConfirmed] = useState(false);

  const preset = useMemo(
    () => presets.find((item) => item.id === selectedPresetId) || presets[0],
    [presets, selectedPresetId]
  );

  // Check if this is a protocol template (has _protocolTemplate property)
  const protocolTemplate = useMemo(() => {
    if (!preset) return null;
    return (preset as any)._protocolTemplate as ProtocolTemplate | undefined;
  }, [preset]);

  const isProtocolTemplate = !!protocolTemplate;

  // Detect CTP protocol types based on presetKey or label
  const isCTPHomeVisit = useMemo(() => {
    if (!preset) return false;
    const presetKey = (preset as any).presetKey || protocolTemplate?.presetKey || '';
    const label = preset.label?.toLowerCase() || '';
    return presetKey.includes('ctp_visit') ||
      presetKey.includes('home_visit') ||
      presetKey.includes('ctp_home_visit') ||
      label.includes('home visit') ||
      label.includes('ctp home');
  }, [preset, protocolTemplate]);

  const isCTPLabs = useMemo(() => {
    if (!preset) return false;
    const presetKey = (preset as any).presetKey || '';
    const label = preset.label?.toLowerCase() || '';
    return presetKey.includes('ctp_lab') ||
      presetKey.includes('labs') ||
      label.includes('lab order') ||
      label.includes('ctp lab');
  }, [preset]);

  // Load patient appointments when modal opens and CTP Home Visit is selected
  useEffect(() => {
    if (isCTPHomeVisit && patient.id) {
      setLoadingAppointments(true);
      api.getPatientAppointmentsForProtocols(patient.id)
        .then(data => {
          setAppointments(data.appointments || []);
          // Auto-select first appointment if available
          if (data.appointments?.length > 0) {
            const apt = data.appointments[0];
            setSelectedAppointmentId(apt.id);
            const aptDate = apt.confirmedDate || apt.suggestedDate;
            if (aptDate) {
              setAnchorDate(new Date(aptDate).toISOString().slice(0, 16));
            }
          }
        })
        .catch(err => console.error('Failed to load appointments:', err))
        .finally(() => setLoadingAppointments(false));
    }
  }, [isCTPHomeVisit, patient.id]);

  // Handle appointment selection
  const handleAppointmentSelect = (aptId: string) => {
    setSelectedAppointmentId(aptId);
    const apt = appointments.find(a => a.id === aptId);
    if (apt) {
      const aptDate = apt.confirmedDate || apt.suggestedDate;
      if (aptDate) {
        setAnchorDate(new Date(aptDate).toISOString().slice(0, 16));
      }
    }
    setAnchorConfirmed(false); // Reset confirmation when changing appointment
  };

  // Validation for CTP protocols
  const canSubmit = useMemo(() => {
    if (submitting) return false;
    if (!preset) return false;

    // For protocol templates, don't require startAt/recurrence
    if (isProtocolTemplate) {
      if (isCTPHomeVisit) {
        // CTP Home Visit requires anchor date + confirmation
        return !!anchorDate && anchorConfirmed;
      }
      // Other protocol templates just need preset
      return true;
    }

    // For engagement plans, require startAt
    if (!startAt) return false;

    if (isCTPHomeVisit) {
      // CTP Home Visit requires anchor date + confirmation
      return !!anchorDate && anchorConfirmed;
    }

    return true;
  }, [submitting, preset, startAt, isProtocolTemplate, isCTPHomeVisit, anchorDate, anchorConfirmed]);

  const handleSubmit = async () => {
    if (!canSubmit) {
      if (isCTPHomeVisit && !anchorDate) {
        setError('Please select or enter the scheduled visit date.');
      } else if (isCTPHomeVisit && !anchorConfirmed) {
        setError('Please confirm the visit date is correct.');
      } else {
        setError('Please choose a preset and start time.');
      }
      return;
    }

    try {
      setSubmitting(true);
      setError(null);

      // If this is a protocol template, use protocol assignment API
      if (isProtocolTemplate && protocolTemplate) {
        // Use anchorDate as startDate for CTP protocols, otherwise use startAt
        const effectiveStartDate = anchorDate || startAt || new Date().toISOString();
        const result = await assignProtocolToPatient(patient.id, {
          templateId: protocolTemplate.id,
          startDate: effectiveStartDate,
          language,
          // Anchor fields for CTP protocols
          anchorType: isCTPHomeVisit ? 'scheduled_visit' : isCTPLabs ? 'lab_order' : 'manual',
          anchorDate: anchorDate || undefined,
          anchorConfirmed: anchorConfirmed || undefined,
        } as any);

        // Update patient status to reflect assigned protocol
        if (result?.template?.name) {
          try {
            await api.updatePatient(patient.id, { status: result.template.name.substring(0, 200) });
          } catch (e) {
            console.error('Failed to update patient status:', e);
          }
        }

        // Show success toast with scheduled time info
        const nextTp = result?.scheduledTouchpoints?.find((tp: any) => tp.status === 'pending');
        const timeInfo = nextTp?.scheduledAt
          ? `. Next ${nextTp.channel === 'call' ? 'call' : 'SMS'} at ${new Date(nextTp.scheduledAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
          : '';
        toast.success(`Protocol assigned${timeInfo}`);

        setSuccess(true);
        onScheduled();
        return;
      }

      // Otherwise, use engagement plan API (for legacy presets)
      if (onSchedule) {
        await onSchedule({
          presetId: preset!.id,
          recurrence,
          startAt,
          notes: notes || undefined,
          channel: preset!.channel,
          // Anchor fields for CTP protocols
          anchorType: isCTPHomeVisit ? 'scheduled_visit' : isCTPLabs ? 'lab_order' : 'manual',
          anchorDate: anchorDate || undefined,
          anchorConfirmed: anchorConfirmed || undefined,
        });
        toast.success('Engagement scheduled successfully');
      } else {
        // Use protocol assignment API directly (preset.id is the template ID)
        const result = await assignProtocolToPatient(patient.id, {
          templateId: preset!.id,
          startDate: startAt,
          language,
          anchorType: isCTPHomeVisit ? 'scheduled_visit' : isCTPLabs ? 'lab_order' : 'manual',
          anchorDate: anchorDate || undefined,
          anchorConfirmed: anchorConfirmed || undefined,
        } as any);

        // Update patient status to reflect assigned protocol
        if (result?.template?.name) {
          try {
            await api.updatePatient(patient.id, { status: result.template.name.substring(0, 200) });
          } catch (e) {
            console.error('Failed to update patient status:', e);
          }
        }

        const nextTp = result?.scheduledTouchpoints?.find((tp: any) => tp.status === 'pending');
        const timeInfo = nextTp?.scheduledAt
          ? `. Next ${nextTp.channel === 'call' ? 'call' : 'SMS'} at ${new Date(nextTp.scheduledAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
          : '';
        toast.success(`Protocol assigned${timeInfo}`);
      }
      setSuccess(true);
      onScheduled();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to schedule engagement';
      setError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const patientName =
    patient.firstName && patient.lastName
      ? `${patient.firstName} ${patient.lastName}`
      : patient.firstName || patient.lastName || patient.phone;

  // MedComm modal system (shared with the patient dialogs). Portaled to <body>
  // so it is not scaled/anchored by `.app-content-zoom`.
  const labelClass = 'mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]';
  const inputClass = 'h-10 w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)]';
  // Selectable tile. Selection = single Sky outline + pale Sky fill.
  const tileClass = (selected: boolean) =>
    `w-full rounded-[12px] border text-left transition-colors ${selected
      ? 'border-[var(--cc-sky-deep)] bg-[var(--cc-sky-bg)] shadow-[inset_0_0_0_1px_var(--cc-sky-deep)]'
      : 'border-[var(--cc-line-strong)] bg-white hover:border-[var(--cc-sky-deep)]'
    }`;

  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-engagement-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <div className="min-w-0">
            <h3 id="schedule-engagement-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">
              Schedule engagement
            </h3>
            <p className="mt-0.5 text-[13px] leading-snug text-[var(--cc-ink-soft)]">
              {isProtocolTemplate
                ? 'Assign this protocol to the patient. Set the visit date for CTP protocols.'
                : 'Pick a preset, start time, and cadence.'}
            </p>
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

        <div className="cc-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
            <dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-2">
              <dt className="text-[13px] font-semibold text-[var(--cc-ink-soft)]">Patient</dt>
              <dd className="min-w-0 break-words text-sm font-medium text-[var(--cc-slate)]">{patientName}</dd>
              <dt className="text-[13px] font-semibold text-[var(--cc-ink-soft)]">Phone</dt>
              <dd className="min-w-0 break-words text-sm font-medium tabular-nums text-[var(--cc-slate)]">{patient.phone}</dd>
            </dl>
          </div>

          <div>
            <label className={labelClass}>Preset</label>
            <div className="space-y-2">
              {presets.map((option) => {
                const isSelected = selectedPresetId === option.id;
                return (
                  <button
                    key={option.id}
                    onClick={() => setSelectedPresetId(option.id)}
                    type="button"
                    aria-pressed={isSelected}
                    className={`${tileClass(isSelected)} px-3 py-2.5`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border-2 ${isSelected
                          ? 'border-[var(--cc-sky-deep)] bg-[var(--cc-sky-deep)] text-white'
                          : 'border-[var(--cc-line-strong)] bg-white'
                          }`}>
                          {isSelected && <Check size={12} strokeWidth={3} />}
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--cc-slate)]">{option.label}</p>
                          <p className="text-[13px] leading-snug text-[var(--cc-ink-soft)]">{option.summary}</p>
                        </div>
                      </div>
                      <span className="shrink-0 rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-[var(--cc-ink-soft)]">
                        {option.channel === 'call' ? 'Voice' : 'Message'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* CTP Home Visit: Appointment Selection & Confirmation */}
          {isCTPHomeVisit && (
            <div className="space-y-4 rounded-[14px] border border-[#e5bf92] bg-[var(--cc-amber-bg)] p-4">
              <div className="flex items-center gap-2 text-[#774f2f]">
                <CalendarDays size={18} />
                <span className="text-sm font-semibold">Scheduled Visit Required</span>
              </div>

              {/* Existing appointments */}
              {loadingAppointments ? (
                <p className="flex items-center gap-2 text-sm text-[#774f2f]">
                  <LoaderCircle className="animate-spin" size={14} /> Loading appointments...
                </p>
              ) : appointments.length > 0 ? (
                <div>
                  <label className={labelClass}>
                    Select Existing Appointment:
                  </label>
                  <div className="space-y-2">
                    {appointments.map((apt) => (
                      <button
                        key={apt.id}
                        type="button"
                        aria-pressed={selectedAppointmentId === apt.id}
                        onClick={() => handleAppointmentSelect(apt.id)}
                        className={`${tileClass(selectedAppointmentId === apt.id)} px-3 py-2`}
                      >
                        <p className="text-sm font-semibold text-[var(--cc-slate)]">
                          {new Date(apt.confirmedDate || apt.suggestedDate || '').toLocaleDateString('en-US', {
                            weekday: 'short',
                            month: 'short',
                            day: 'numeric',
                            hour: 'numeric',
                            minute: '2-digit',
                          })}
                        </p>
                        <p className="text-[13px] text-[var(--cc-ink-soft)]">
                          {apt.appointmentType} {apt.provider ? `• ${apt.provider}` : ''}
                        </p>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-[#774f2f]">
                  No scheduled visits found. Please enter the visit date below.
                </p>
              )}

              {/* Manual date entry */}
              <div>
                <label className={labelClass}>
                  Scheduled Visit Date/Time: <span className="text-[var(--cc-red)]">*</span>
                </label>
                <input
                  type="datetime-local"
                  value={anchorDate}
                  onChange={(e) => {
                    setAnchorDate(e.target.value);
                    setAnchorConfirmed(false);
                  }}
                  className={inputClass}
                  required
                />
              </div>

              {/* Confirmation checkbox */}
              <label className="flex cursor-pointer items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={anchorConfirmed}
                  onChange={(e) => setAnchorConfirmed(e.target.checked)}
                  disabled={!anchorDate}
                  className="mt-0.5 h-4 w-4 shrink-0"
                />
                <span className="text-sm text-[#774f2f]">
                  I confirm this is the correct visit appointment time
                </span>
              </label>
            </div>
          )}

          {/* CTP Labs: Timing info */}
          {isCTPLabs && (
            <div className="cc-banner cc-banner--info">
              <FlaskConical size={18} className="mt-0.5 shrink-0" />
              <div>
                <span className="font-semibold">Lab Order Outreach</span>
                <p className="mt-0.5">
                  Outreach timing will begin based on the current time. First call attempt will be scheduled for the next available morning slot (9am).
                </p>
              </div>
            </div>
          )}

          {/* Start time and Recurrence - Only show for engagement plans, not protocol templates */}
          {!isProtocolTemplate && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass}>
                  Start time
                </label>
                <input
                  type="datetime-local"
                  value={startAt}
                  onChange={(e) => setStartAt(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>
                  Recurrence
                </label>
                <div className="grid grid-cols-1 gap-2">
                  {recurrenceOptions.map((option) => {
                    const isSelected = recurrence === option.value;
                    return (
                      <button
                        key={option.value}
                        onClick={() => setRecurrence(option.value)}
                        aria-pressed={isSelected}
                        className={`${tileClass(isSelected)} min-h-[40px] px-3 text-sm font-semibold text-[var(--cc-slate)]`}
                        type="button"
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Language */}
          <div>
            <label className={labelClass}>
              Language
            </label>
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value as 'en' | 'es')}
              className={inputClass}
            >
              <option value="en">English</option>
              <option value="es">Spanish</option>
            </select>
          </div>

          <div>
            <label className={labelClass}>
              Notes (optional)
            </label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              placeholder="Optional context (preferences, guardrails)."
              className="block w-full resize-y rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm leading-relaxed text-[var(--cc-ink)]"
            />
          </div>

          {error && (
            <div className="cc-banner cc-banner--error" role="alert">{error}</div>
          )}

          {success && (
            <div className="cc-banner cc-banner--ok" role="status">Engagement scheduled.</div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="cc-btn min-h-[40px]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            className="cc-btn cc-btn--primary min-h-[40px]"
          >
            {submitting ? 'Scheduling...' : 'Schedule'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
