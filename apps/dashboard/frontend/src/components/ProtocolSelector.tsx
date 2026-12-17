import { useEffect, useMemo, useState } from 'react';
import { getProtocolTemplates, type ProtocolTemplate } from '../api';
import { useProtocolAssignment } from '../hooks/useProtocolAssignment';

interface ProtocolSelectorProps {
  patientId: string;
  patientName?: string;
  patientLanguage?: 'en' | 'es';
  onAssigned?: () => void;
  onCancel?: () => void;
}

const ALLOWED_PRESET_KEYS = [
  'ctp_visit_confirm_day_before',
  'ctp_lab_order_immediate',
  'ctp_home_visit_confirm',
  'labs_prelab',
  'labs_results',
  'ctp_home_visit_day_before',
  'ctp_symptom_followup',
];

export default function ProtocolSelector({
  patientId,
  patientName,
  patientLanguage = 'en',
  onAssigned,
  onCancel,
}: ProtocolSelectorProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [presets, setPresets] = useState<ProtocolTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [language, setLanguage] = useState<'en' | 'es'>(patientLanguage);
  const [startDate, setStartDate] = useState(new Date().toISOString().split('T')[0]);
  const [startTime, setStartTime] = useState('09:00');
  const { assign, submitting } = useProtocolAssignment();

  useEffect(() => {
    void loadTemplates();
  }, []);

  async function loadTemplates() {
    try {
      setLoading(true);
      setError(null);

      const { presets: presetTemplates, custom: customTemplates } = await getProtocolTemplates();
      const available = [...presetTemplates, ...customTemplates].filter(
        (template) => (template.presetKey && ALLOWED_PRESET_KEYS.includes(template.presetKey)) || !template.presetKey
      );

      const recommended =
        available.find((template) => template.presetKey === 'ctp_symptom_followup') ||
        available[0] ||
        null;

      setPresets(available);
      setSelectedTemplateId(recommended?.id || null);
    } catch (err) {
      console.error('Failed to load care journeys:', err);
      setError('Failed to load available care journeys');
    } finally {
      setLoading(false);
    }
  }

  const selectedTemplate = useMemo(
    () => presets.find((template) => template.id === selectedTemplateId) || null,
    [presets, selectedTemplateId]
  );

  async function handleAssign() {
    if (!selectedTemplateId || !selectedTemplate) {
      setError('Please select a care journey');
      return;
    }

    setError(null);

    const combinedDateTime = new Date(`${startDate}T${startTime}`).toISOString();
    const presetKey = selectedTemplate.presetKey || '';
    const isCTP = presetKey.includes('ctp_') || presetKey.includes('home_visit') || presetKey.includes('lab');

    const result = await assign({
      patientId,
      templateId: selectedTemplateId,
      startDate: combinedDateTime,
      language,
      ...(isCTP
        ? {
            anchorType: presetKey.includes('lab') ? 'lab_order' : 'scheduled_visit',
            anchorDate: combinedDateTime,
            anchorConfirmed: true,
          }
        : {}),
    });

    if (!result.success) {
      setError(result.error || 'Failed to assign care journey');
      return;
    }

    onAssigned?.();
  }

  if (loading) {
    return (
      <div className="rounded-2xl border border-[var(--border)] bg-white p-8 flex items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--brand-primary)]"></div>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-[var(--border)] bg-white shadow-sm">
      <div className="border-b border-[var(--border)] px-6 py-5">
        <h2 className="text-lg font-semibold text-[var(--fg)]">Assign care journey</h2>
        <p className="mt-1 text-sm text-[var(--fg-muted)]">
          {patientName ? `Choose the best-fit journey for ${patientName}.` : 'Choose a clinician-reviewed journey and confirm the start date.'}
        </p>
      </div>

      <div className="space-y-6 px-6 py-5">
        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div>
          <div className="mb-3 flex items-center justify-between gap-3">
            <h3 className="text-sm font-medium text-[var(--fg)]">Available journeys</h3>
            <span className="rounded-full bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--fg-muted)]">
              Recommended default preselected
            </span>
          </div>

          <div className="space-y-3">
            {presets.map((template) => (
              <JourneyOption
                key={template.id}
                template={template}
                selected={template.id === selectedTemplateId}
                onSelect={() => setSelectedTemplateId(template.id)}
              />
            ))}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)]/40 p-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label className="text-sm font-medium text-[var(--fg)]" htmlFor="journey-start-date">
                Start date
              </label>
              <input
                id="journey-start-date"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-white px-4 py-3 text-sm text-[var(--fg)] shadow-inner transition focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30"
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium text-[var(--fg)]" htmlFor="journey-start-time">
                Start time
              </label>
              <input
                id="journey-start-time"
                type="time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-white px-4 py-3 text-sm text-[var(--fg)] shadow-inner transition focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30"
              />
            </div>
          </div>

          <div className="mt-4 space-y-2">
            <label className="text-sm font-medium text-[var(--fg)]" htmlFor="journey-language">
              Conversation language
            </label>
            <select
              id="journey-language"
              value={language}
              onChange={(e) => setLanguage(e.target.value as 'en' | 'es')}
              className="w-full rounded-xl border border-[var(--border)] bg-white px-4 py-3 text-sm text-[var(--fg)] shadow-inner transition focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30"
            >
              <option value="en">English</option>
              <option value="es">Spanish</option>
            </select>
          </div>
        </div>

        <div className="flex justify-end gap-3">
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center justify-center rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium text-[var(--fg-muted)] transition-colors hover:bg-white hover:text-[var(--fg)]"
            >
              Cancel
            </button>
          )}
          <button
            type="button"
            onClick={handleAssign}
            disabled={submitting || !selectedTemplateId}
            className="inline-flex items-center justify-center rounded-full bg-[var(--brand-primary)] px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-lg disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Assigning…' : 'Confirm and assign'}
          </button>
        </div>
      </div>
    </div>
  );
}

function JourneyOption({
  template,
  selected,
  onSelect,
}: {
  template: ProtocolTemplate;
  selected: boolean;
  onSelect: () => void;
}) {
  const touchpointCount = template.touchpoints?.length || 0;
  const isRecommended = template.presetKey === 'ctp_symptom_followup';

  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full rounded-2xl border px-4 py-4 text-left transition-all ${
        selected
          ? 'border-[var(--brand-primary)] bg-[rgba(167,207,242,0.08)] shadow-sm'
          : 'border-[var(--border)] bg-white hover:border-[var(--brand-primary)]/40 hover:bg-slate-50'
      }`}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--bg-elevated)] text-sm font-semibold text-[var(--brand-primary)]">
          {touchpointCount}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium text-[var(--fg)]">{template.name}</p>
            <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--fg-muted)]">
              {touchpointCount} touchpoint{touchpointCount === 1 ? '' : 's'}
            </span>
            {isRecommended && (
              <span className="rounded-full bg-[var(--brand-accent)]/25 px-2 py-0.5 text-[11px] font-semibold text-[#7d4f47]">
                Recommended
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-[var(--fg-muted)]">
            {template.description || 'Clinician-reviewed patient follow-up journey.'}
          </p>
        </div>
        <div className="mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--border)]">
          {selected && <div className="h-2.5 w-2.5 rounded-full bg-[var(--brand-primary)]" />}
        </div>
      </div>
    </button>
  );
}
