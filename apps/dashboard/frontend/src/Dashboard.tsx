import { useEffect, useState, useMemo } from 'react';
import { api, type Patient } from './api';
import PatientList from './components/patients/PatientList';
import { useI18n } from './lib/i18n';
import { AlertTriangle, Plus, Search } from 'lucide-react';
import { PageHeader, PageShell, Spinner } from './components/command-center/primitives';

type DashboardMetrics = {
  totalVoiceMinutes: number;
  totalOutboundMessages: number;
  escalationsNeedingReview: number;
};

export default function Dashboard() {
  const { t } = useI18n();
  const AVG_CONVERSATION_TIME_MINUTES = 18;
  const [patients, setPatients] = useState<Patient[]>([]);
  const [filteredPatients, setFilteredPatients] = useState<Patient[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [conditionFilter, setConditionFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const navigateToEnrollment = () => {
    window.history.pushState({}, '', '/patient-enrollment');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  // Derive distinct protocol/status values from the actual patient list
  const availableStatuses = useMemo(() => {
    const statuses = new Set<string>();
    patients.forEach((p) => {
      const s = p.status || 'Not Assigned';
      if (s && s !== 'Not Assigned') statuses.add(s);
    });
    return Array.from(statuses).sort();
  }, [patients]);

  useEffect(() => {
    fetchPatients();
  }, []);

  useEffect(() => {
    let result = [...patients];

    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      result = result.filter((p) =>
        p.firstName?.toLowerCase().includes(query) ||
        p.lastName?.toLowerCase().includes(query) ||
        p.phone.includes(query)
      );
    }

    if (conditionFilter) {
      result = result.filter((p) => (p.diseasePhase || 'unknown') === conditionFilter);
    }

    if (statusFilter) {
      result = result.filter((p) => {
        const status = p.status || 'Not Assigned';
        return status === statusFilter;
      });
    }

    if (priorityFilter) {
      result = result.filter((p) => {
        const key = p.id || p.phone || 'unknown';
        let hash = 0;
        for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
        const priority = ['A', 'B', 'C'][hash % 3];
        return priority === priorityFilter;
      });
    }

    setFilteredPatients(result);
  }, [patients, searchQuery, conditionFilter, statusFilter, priorityFilter]);

  const fetchPatients = async () => {
    try {
      setLoading(true);
      setError(null);
      const [patientData, analyticsData] = await Promise.all([
        api.getPatients(),
        api.getAnalytics(),
      ]);

      setPatients(patientData);
      setFilteredPatients(patientData);
      if (analyticsData) {
        const voiceMinutes = Math.round(
          Number(
            analyticsData.totalVoiceMinutes ??
            ((analyticsData.totalDurationSec ?? analyticsData.totalCallDurationSec ?? 0) / 60)
          )
        );
        setMetrics({
          totalVoiceMinutes: Number.isFinite(voiceMinutes) ? voiceMinutes : 0,
          totalOutboundMessages: Number(
            analyticsData.totalOutboundMessages ??
            analyticsData.messagesByDirection?.outbound ??
            0
          ),
          escalationsNeedingReview: Number(
            analyticsData.escalationsNeedingReview ??
            analyticsData.escalationsByStatus?.unreviewed ??
            0
          ),
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load patients');
    } finally {
      setLoading(false);
    }
  };

  const handlePatientCreated = async () => {
    // Refresh list and analytics after creating a patient
    await fetchPatients();
  };

  const goToEscalations = () => {
    window.history.pushState({}, '', '/escalations');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const metricCards = metrics || {
    totalVoiceMinutes: 0,
    totalOutboundMessages: 0,
    escalationsNeedingReview: 0,
  };

  const fieldLabel = 'mb-2 block text-[13px] font-medium text-[var(--cc-ink-soft)]';
  const fieldControl =
    'h-11 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3.5 text-sm text-[var(--cc-ink)]';

  return (
    <PageShell>
      <PageHeader
        eyebrow="Care Team · Patients"
        title="Patients"
        actions={
          <button type="button" onClick={navigateToEnrollment} className="cc-btn cc-btn--primary min-h-[40px]">
            <Plus size={16} aria-hidden="true" />
            Add patient
          </button>
        }
      />

      <div className="cc-card mb-6 p-5">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-5">
          <div className="md:col-span-2">
            <label htmlFor="legacy-patient-search" className={fieldLabel}>
              {t('patients.searchLabel')}
            </label>
            <div className="relative">
              <Search
                size={16}
                className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--cc-ink-soft)]"
                aria-hidden="true"
              />
              <input
                id="legacy-patient-search"
                type="text"
                placeholder={t('patients.search')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className={`${fieldControl} pl-10`}
              />
            </div>
          </div>

          <div>
            <label htmlFor="legacy-patient-condition" className={fieldLabel}>
              Condition
            </label>
            <select
              id="legacy-patient-condition"
              value={conditionFilter}
              onChange={(e) => setConditionFilter(e.target.value)}
              className={fieldControl}
            >
              <option value="">All</option>
              <option value="post-acute-followup">Post-acute follow-up</option>
              <option value="active-disease">Active disease</option>
              <option value="preventive-wellness">Preventive wellness</option>
              <option value="unknown">Unknown</option>
            </select>
          </div>

          <div>
            <label htmlFor="legacy-patient-protocol" className={fieldLabel}>
              Protocol
            </label>
            <select
              id="legacy-patient-protocol"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className={fieldControl}
            >
              <option value="">All</option>
              <option value="Not Assigned">Not Assigned</option>
              {availableStatuses.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="legacy-patient-priority" className={fieldLabel}>
              Priority
            </label>
            <select
              id="legacy-patient-priority"
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              className={fieldControl}
            >
              <option value="">All</option>
              <option value="A">A</option>
              <option value="B">B</option>
              <option value="C">C</option>
            </select>
          </div>
        </div>
      </div>

      {error && (
        <div className="cc-banner cc-banner--error mb-6" role="alert">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {loading ? (
        <div className="cc-card" role="status" aria-label="Loading patients">
          <Spinner />
        </div>
      ) : (
        <PatientList
          patients={filteredPatients}
          onPatientUpdate={fetchPatients}
          onAddPatient={navigateToEnrollment}
        />
      )}
    </PageShell>
  );
}
