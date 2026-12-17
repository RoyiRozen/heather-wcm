import { useEffect, useMemo, useState } from 'react';
import ScheduleEngagementModal, {
  type EngagementPreset,
  type Recurrence,
} from '../components/patients/ScheduleEngagementModal';
import { api } from '../api';
import type { Campaign, CampaignStep, Patient, PatientCampaignAssignment } from '../api';

const recurrenceDelays: Record<Recurrence, number[]> = {
  daily: [0, 1, 2, 3, 4],
  twice_weekly: [0, 3, 7, 10],
  weekly: [0, 7, 14, 21],
};

const recurrenceLabels: Record<Recurrence, string> = {
  daily: 'Daily',
  twice_weekly: 'Twice weekly',
  weekly: 'Weekly',
};

const PRESETS: EngagementPreset[] = [
  {
    id: 'daily_check_in',
    label: 'Daily check-in',
    summary: 'Quick daily check-in by SMS.',
    channel: 'message',
    defaultTimeOfDay: '09:00',
    topic: 'wellbeing_check',
    template: 'Check in with {{patient_first_name}} about symptoms, mood, and concerns.',
  },
  {
    id: 'medication_support',
    label: 'Medication support',
    summary: 'Medication reminders + adherence nudge.',
    channel: 'message',
    defaultTimeOfDay: '08:00',
    topic: 'medication',
    template: 'Friendly medication reminder. Confirm doses and ask about side effects.',
  },
  {
    id: 'voice_follow_up',
    label: 'Voice follow-up',
    summary: 'Short voice follow-up call.',
    channel: 'call',
    defaultTimeOfDay: '17:00',
    topic: 'follow_up',
    template: 'Voice follow-up to gather updates and escalate if needed.',
  },
];

function buildPresetSteps(preset: EngagementPreset, recurrence: Recurrence): CampaignStep[] {
  const delays = recurrenceDelays[recurrence] || recurrenceDelays.weekly;
  return delays.map((delay, idx) => ({
    stepOrder: idx,
    type: preset.channel === 'call' ? 'call' : 'sms',
    timing: {
      delayFromStart: delay,
      timeOfDay: preset.defaultTimeOfDay || '09:00',
      timezoneAware: true,
    },
    content: {
      messageTemplate: preset.template || '',
      topic: preset.topic || preset.id,
    },
  }));
}

export default function CampaignsPage() {
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);

  const [patientLookupId, setPatientLookupId] = useState('');
  const [patients, setPatients] = useState<Patient[]>([]);
  const [patientsLoading, setPatientsLoading] = useState(false);
  const [patientsError, setPatientsError] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState(PRESETS[0].id);
  const [selectedRecurrence, setSelectedRecurrence] = useState<Recurrence>('weekly');
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [selectedPatient, setSelectedPatient] = useState<Patient | null>(null);
  const [presetLoading, setPresetLoading] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [assignResult, setAssignResult] = useState<PatientCampaignAssignment | null>(null);
  const [assignLoading, setAssignLoading] = useState(false);

  const [monitorPatientId, setMonitorPatientId] = useState('');
  const [assignments, setAssignments] = useState<PatientCampaignAssignment[]>([]);
  const [monitorLoading, setMonitorLoading] = useState(false);

  useEffect(() => {
    void loadCampaigns();
    void loadPatients();
  }, []);

  const selectedPreset = useMemo(
    () => PRESETS.find((preset) => preset.id === selectedPresetId) || PRESETS[0],
    [selectedPresetId]
  );

  const patientOptions = useMemo(() => {
    const displayName = (patient: Patient) => {
      const name =
        patient.firstName && patient.lastName
          ? `${patient.firstName} ${patient.lastName}`
          : patient.firstName || patient.lastName || '';
      return name ? `${name} • ${patient.phone}` : patient.phone;
    };

    return [...patients]
      .sort((a, b) => displayName(a).localeCompare(displayName(b)))
      .map((patient) => ({
        id: patient.id,
        label: displayName(patient),
        isActive: patient.isActive,
      }));
  }, [patients]);

  async function loadCampaigns() {
    try {
      setLoading(true);
      const data = await api.getCampaigns();
      setCampaigns(data);
    } catch (error) {
      console.error('Failed to load campaigns', error);
    } finally {
      setLoading(false);
    }
  }

  async function loadPatients() {
    setPatientsLoading(true);
    setPatientsError(null);
    try {
      const data = await api.getPatients();
      setPatients(data);
    } catch (error) {
      console.error('Failed to load patients', error);
      setPatientsError(error instanceof Error ? error.message : 'Failed to load patients');
    } finally {
      setPatientsLoading(false);
    }
  }

  const loadAssignments = async (patientId?: string) => {
    const targetId = patientId || monitorPatientId;
    if (!targetId) return;
    setMonitorLoading(true);
    try {
      const data = await api.getAssignmentsForPatient(targetId);
      setAssignments(data);
    } catch (error) {
      console.error('Failed to load assignments', error);
    } finally {
      setMonitorLoading(false);
    }
  };

  const updateAssignmentStatus = async (
    id: string,
    status: 'active' | 'paused' | 'completed' | 'stopped'
  ) => {
    await api.updateAssignmentStatus(id, status);
    await loadAssignments();
  };

  const markScheduled = async (id: string, status: 'completed' | 'skipped' | 'cancelled') => {
    await api.updateScheduledIntervention(id, { status });
    await loadAssignments();
  };

  const ensureCampaignForPreset = async (preset: EngagementPreset, recurrence: Recurrence) => {
    const name = `${preset.label} (${recurrenceLabels[recurrence]})`;
    const steps = buildPresetSteps(preset, recurrence);
    const existing = campaigns.find((c) => c.name === name);

    if (existing?.id) {
      const updated = await api.updateCampaign(existing.id, {
        name,
        description: preset.summary,
        isActive: true,
        steps,
      });
      setCampaigns((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      return updated;
    }

    const created = await api.createCampaign({
      name,
      description: preset.summary,
      steps,
    });
    setCampaigns((prev) => [...prev, created]);
    return created;
  };

  const handleOpenModal = async () => {
    if (!patientLookupId) {
      setScheduleError('Select a patient to schedule.');
      return;
    }
    try {
      setPresetLoading(true);
      setScheduleError(null);
      const details = await api.getPatient(patientLookupId);
      setSelectedPatient(details.patient);
      setShowScheduleModal(true);
    } catch (error) {
      console.error('Unable to load patient', error);
      setScheduleError('Could not load patient. Please try again.');
    } finally {
      setPresetLoading(false);
    }
  };

  const handleSchedulePreset = async ({
    startAt,
    recurrence,
  }: {
    startAt: string;
    recurrence: Recurrence;
  }) => {
    if (!selectedPatient || !selectedPreset) return;
    setAssignLoading(true);
    try {
      const campaign = await ensureCampaignForPreset(selectedPreset, recurrence);
      const result = await api.assignCampaign(campaign.id!, {
        patientId: selectedPatient.id,
        startDate: startAt ? new Date(startAt).toISOString() : undefined,
      });
      setAssignResult(result as PatientCampaignAssignment);
      setMonitorPatientId(selectedPatient.id);
      await loadAssignments(selectedPatient.id);
      setShowScheduleModal(false);
    } catch (error) {
      console.error('Failed to schedule preset', error);
      setScheduleError('Failed to schedule preset. Please retry.');
    } finally {
      setAssignLoading(false);
    }
  };

  return (
    <div className="min-h-screen">
      <div className="max-w-7xl mx-auto px-6 py-8">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-semibold text-[var(--mc-ink)] mb-1">Scheduler</h1>
            <p className="text-sm text-[var(--fg-muted)]">Assign an outreach preset to a patient.</p>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="card p-6 lg:col-span-2">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-[var(--fg)]">Presets</h2>
              {loading && <span className="text-xs text-[var(--fg-muted)]">Syncing…</span>}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  onClick={() => setSelectedPresetId(preset.id)}
                  className={`text-left p-4 rounded-lg border transition ${
                    selectedPresetId === preset.id
                      ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)]/10 shadow-sm'
                      : 'border-[var(--border)] hover:bg-gray-50'
                  }`}
                  type="button"
                >
                  <div className="flex items-center justify-between">
                    <p className="font-semibold text-[var(--fg)]">{preset.label}</p>
                    <span className="text-[10px] uppercase tracking-wide text-[var(--fg-muted)]">
                      {preset.channel === 'call' ? 'Voice' : 'Message'}
                    </span>
                  </div>
                </button>
              ))}
            </div>

            <div className="mt-4 flex items-start justify-between gap-4 rounded-lg bg-[var(--bg-elevated)] px-4 py-3">
              <div>
                <p className="text-sm font-semibold text-[var(--fg)]">{selectedPreset.label}</p>
                <p className="text-xs text-[var(--fg-muted)]">{selectedPreset.summary}</p>
              </div>
              <p className="text-xs text-[var(--fg-muted)] whitespace-nowrap">
                Default {selectedPreset.defaultTimeOfDay || '09:00'}
              </p>
            </div>
          </div>

          <div className="card p-6">
            <h2 className="text-lg font-semibold text-[var(--fg)] mb-4">Schedule</h2>
            <div className="space-y-3">
            <div>
              <label className="block text-sm font-medium text-[var(--fg)] mb-1">Patient</label>
              <select
                value={patientLookupId}
                onChange={(e) => setPatientLookupId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-white px-3 py-2 text-sm"
                disabled={patientsLoading}
              >
                <option value="">{patientsLoading ? 'Loading patients…' : 'Select a patient…'}</option>
                {patientOptions.map((patient) => (
                  <option key={patient.id} value={patient.id}>
                    {patient.label}
                  </option>
                ))}
              </select>
              {patientsError && (
                <p className="text-xs text-red-600 mt-1">
                  Failed to load patients. {patientsError}
                </p>
              )}
            </div>
            <div>
              <label className="block text-sm font-medium text-[var(--fg)] mb-1">Recurrence</label>
              <div className="grid grid-cols-3 gap-2">
                {Object.entries(recurrenceLabels).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setSelectedRecurrence(key as Recurrence)}
                    className={`px-3 py-2 rounded-lg border text-sm ${
                      selectedRecurrence === key
                        ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)]/10'
                        : 'border-[var(--border)] hover:bg-gray-50'
                    }`}
                    type="button"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {scheduleError && (
              <div className="bg-red-50 border-l-4 border-red-400 p-3 rounded text-sm text-red-700">
                {scheduleError}
              </div>
            )}

            <button
              onClick={handleOpenModal}
              disabled={!patientLookupId || presetLoading || assignLoading}
              className="w-full btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50"
            >
              {presetLoading ? 'Loading…' : assignLoading ? 'Scheduling…' : 'Schedule'}
            </button>

            {assignResult && (
              <div className="mt-2 border border-[var(--border)] rounded-lg p-3">
                <h4 className="font-semibold text-sm mb-2">Scheduled</h4>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {assignResult.scheduled.map((item) => (
                    <div
                      key={item.id}
                      className="text-sm flex items-center justify-between border border-[var(--border)] rounded-md px-3 py-2"
                    >
                      <div>
                        <p className="font-semibold text-[var(--fg)] capitalize">{item.type}</p>
                        <p className="text-xs text-[var(--fg-muted)]">
                          Scheduled {new Date(item.scheduledAt).toLocaleString()}
                        </p>
                      </div>
                      <span className="text-xs text-[var(--fg-muted)]">{item.status}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

        <div className="card p-6 mt-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-[var(--fg)]">Monitoring</h2>
            <button
              onClick={() => loadAssignments()}
              className="text-sm px-3 py-2 rounded-lg border border-[var(--border)] hover:bg-gray-50"
              type="button"
            >
              Refresh
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">
            <div>
              <label className="text-xs text-[var(--fg-muted)]">Patient</label>
              <select
                value={monitorPatientId}
                onChange={(e) => setMonitorPatientId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-white px-3 py-2 text-sm"
                disabled={patientsLoading}
              >
                <option value="">{patientsLoading ? 'Loading patients…' : 'Select a patient…'}</option>
                {patientOptions.map((patient) => (
                  <option key={patient.id} value={patient.id}>
                    {patient.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end">
              <button
                onClick={() => loadAssignments()}
                disabled={!monitorPatientId || monitorLoading}
                className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50"
                type="button"
              >
                {monitorLoading ? 'Loading…' : 'Load'}
              </button>
            </div>
          </div>

          {assignments.length === 0 ? (
            <p className="text-sm text-[var(--fg-muted)]">No assignments yet.</p>
          ) : (
            <div className="space-y-3 max-h-[460px] overflow-y-auto pr-1">
              {assignments.map((item) => (
                <div key={item.assignment.id} className="border border-[var(--border)] rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-semibold text-[var(--fg)]">{item.assignment.campaignId}</p>
                      <p className="text-xs text-[var(--fg-muted)]">
                        Started {new Date(item.assignment.startDate).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs px-2 py-1 rounded-full bg-gray-100 text-[var(--fg)] capitalize">
                        {item.assignment.status}
                      </span>
                      <button
                        onClick={() =>
                          updateAssignmentStatus(
                            item.assignment.id,
                            item.assignment.status === 'paused' ? 'active' : 'paused'
                          )
                        }
                        className="text-xs px-2 py-1 rounded border border-[var(--border)]"
                        type="button"
                      >
                        {item.assignment.status === 'paused' ? 'Resume' : 'Pause'}
                      </button>
                      <button
                        onClick={() => updateAssignmentStatus(item.assignment.id, 'stopped')}
                        className="text-xs px-2 py-1 rounded border border-[var(--border)] text-red-500"
                        type="button"
                      >
                        Stop
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2">
                    {item.scheduled.map((sched) => (
                      <div
                        key={sched.id}
                        className="flex items-center justify-between text-sm border border-[var(--border)] rounded-md px-3 py-2"
                      >
                        <div>
                          <p className="font-semibold text-[var(--fg)] capitalize">{sched.type}</p>
                          <p className="text-xs text-[var(--fg-muted)]">
                            {new Date(sched.scheduledAt).toLocaleString()}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-[var(--fg-muted)] capitalize">{sched.status}</span>
                          {sched.status === 'pending' && (
                            <>
                              <button
                                onClick={() => markScheduled(sched.id, 'completed')}
                                className="text-xs px-2 py-1 rounded border border-[var(--border)] text-green-600"
                                type="button"
                              >
                                Done
                              </button>
                              <button
                                onClick={() => markScheduled(sched.id, 'skipped')}
                                className="text-xs px-2 py-1 rounded border border-[var(--border)] text-[var(--fg-muted)]"
                                type="button"
                              >
                                Skip
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {showScheduleModal && selectedPatient && (
          <ScheduleEngagementModal
            patient={selectedPatient}
            onClose={() => setShowScheduleModal(false)}
            onScheduled={() => setShowScheduleModal(false)}
            presets={PRESETS}
            defaultPresetId={selectedPresetId}
            defaultRecurrence={selectedRecurrence}
            onSchedule={({ startAt, recurrence }) =>
              handleSchedulePreset({
                startAt,
                recurrence,
              })
            }
          />
        )}
      </div>
    </div>
  );
}
