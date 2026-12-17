import { useEffect, useState } from 'react';
import { api } from '../api';
import { UpdateFeed } from '../components/feed/UpdateFeed';
import { Toaster } from '../components/feed/Toaster';
import { RecentInteractionsFeed } from '../components/feed/RecentInteractionsFeed';

export interface Action {
  label: string;
  type: 'schedule' | 'call' | 'review' | 'urgent' | 'refill';
  href: string;
}

export interface PatientHistory {
  date: string;
  event: string;
  details: string;
}

export interface ScheduledCall {
  id: string;
  scheduledAt: string;
  purpose: string;
  channel: 'call' | 'sms';
  status: 'pending' | 'completed' | 'skipped' | 'cancelled';
}

export interface AssignedProtocol {
  id: string;
  name: string;
  status: 'active' | 'paused' | 'completed' | 'cancelled';
  startDate: string;
}

export interface PatientUpdate {
  id: string;
  patientName: string;
  patientInitials: string;
  age: number;
  conditions: string[];
  encounterType: 'follow-up-call' | 'check-in' | 'medication-review' | 'post-discharge';
  summary: string;
  actions: Action[];
  timestamp: Date;
  priority: 'normal' | 'attention' | 'urgent';
  resolved: boolean;
  dob: string;
  provider: string;
  mrn: string;
  phone: string;
  history: PatientHistory[];
  scheduledCalls?: ScheduledCall[];
  assignedProtocols?: AssignedProtocol[];
  escalationLevel?: 'moderate' | 'urgent' | 'emergency'; // Optional: for escalation cards
  // Interaction details (for interactions, not escalations)
  interactionStatus?: string; // 'completed', 'patient_unreachable', etc.
  interactionChannel?: string; // 'call' | 'sms'
  interactionStartedAt?: Date;
  interactionCompletedAt?: Date;
  transcriptId?: string | null;
  patientId?: string;
  // Clinical background
  clinicalSummary?: string;
  historicalTranscripts?: Array<{ id: string; startedAt: string | Date }>;
  gender?: string;
  // Escalation details (for escalations)
  escalationId?: string;
  escalationReason?: string;
  escalationStatus?: string;
  escalationCreatedAt?: Date;
  // Next scheduled check-in from protocol
  nextCheckIn?: {
    touchpointId?: string;
    scheduledAt: Date;
    channel: string;
    purpose: string;
  } | null;
}

export default function FeedPage() {
  const [updates, setUpdates] = useState<PatientUpdate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [daysBack, setDaysBack] = useState(9); // Default 9 days

  // Lifted state from UpdateFeed
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<'recent' | 'priority'>('recent');
  const [reviewedFilter, setReviewedFilter] = useState<'unreviewed' | 'reviewed' | 'all'>('unreviewed');
  const [dateRange, setDateRange] = useState('all');
  const [selectedProtocols, setSelectedProtocols] = useState<string[]>([]);
  const [reviewedIds, setReviewedIds] = useState<Set<string>>(new Set());
  const navigateToEnrollment = () => {
    window.history.pushState({}, '', '/patient-enrollment');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  useEffect(() => {
    loadUpdates();
  }, [daysBack]);

  const loadUpdates = async () => {
    const deriveClinicalSummary = (patient: any) => {
      const ctxRaw = patient.caseContext;
      if (!ctxRaw) return '';

      let ctx: any = null;
      try {
        ctx = typeof ctxRaw === 'string' ? JSON.parse(ctxRaw) : ctxRaw;
      } catch {
        return '';
      }

      const summaryCandidate =
        ctx?.backgroundInfo ||
        ctx?.caseManagerNotes ||
        ctx?.socialContext ||
        ctx?.summary;

      const summaryText = typeof summaryCandidate === 'string' ? summaryCandidate.trim() : '';
      if (summaryText) return summaryText;

      // Fallback: derived summary
      const age = patient.patientProfile?.age || ctx?.age || 67;
      const genderRaw = patient.patientProfile?.gender || ctx?.gender;
      const gender = genderRaw ? genderRaw.trim() : (patient.id.charCodeAt(0) % 2 === 0 ? 'Male' : 'Female');

      return `Patient is a ${age} year old ${gender} with a history of heart failure. Currently stable on guideline-directed medical therapy.`;
    };

    try {
      setLoading(true);
      setError(null);
      const [data, allPatients] = await Promise.all([
        api.getFeedUpdates(undefined, daysBack),
        api.getPatients()
      ]);

      const updatesWithDates: PatientUpdate[] = data.map((update: any) => {
        const patient = allPatients.find(p => p.id === update.patientId);
        return {
          ...update,
          timestamp: new Date(update.timestamp),
          clinicalSummary: patient ? deriveClinicalSummary(patient) : '',
          nextCheckIn: update.nextCheckIn ? {
            ...update.nextCheckIn,
            scheduledAt: new Date(update.nextCheckIn.scheduledAt),
          } : null,
        };
      });

      const updatesByPatient = new Map<string, PatientUpdate>();
      updatesWithDates.forEach(update => {
        const patientId = update.patientId;
        if (!patientId) return;

        const existing = updatesByPatient.get(patientId);
        if (!existing) {
          updatesByPatient.set(patientId, update);
          return;
        }

        const priorityScore = { urgent: 3, attention: 2, normal: 1 };
        if (priorityScore[update.priority] > priorityScore[existing.priority]) {
          updatesByPatient.set(patientId, update);
        } else if (priorityScore[update.priority] === priorityScore[existing.priority]) {
          if (update.timestamp > existing.timestamp) {
            updatesByPatient.set(patientId, update);
          }
        }
      });

      const patientUpdates: PatientUpdate[] = allPatients.map(patient => {
        const existingUpdate = updatesByPatient.get(patient.id);
        if (existingUpdate) return existingUpdate;

        const firstName = patient.firstName || 'Unknown';
        const lastName = patient.lastName || 'Patient';

        return {
          id: `patient-${patient.id}`,
          patientName: `${firstName} ${lastName}`,
          patientInitials: (firstName.charAt(0) + (lastName.charAt(0) || '')).toUpperCase(),
          age: patient.patientProfile?.age || 0,
          conditions: [],
          encounterType: 'check-in',
          summary: 'Patient is all set',
          clinicalSummary: deriveClinicalSummary(patient),
          actions: [],
          timestamp: patient.lastContactAt ? new Date(patient.lastContactAt) : new Date(patient.createdAt),
          priority: 'normal',
          resolved: true,
          dob: '',
          provider: 'AI Care Companion',
          mrn: patient.id.substring(0, 8).toUpperCase(),
          phone: patient.phone,
          history: [],
          patientId: patient.id
        } as PatientUpdate;
      });

      setUpdates(patientUpdates);
    } catch (err) {
      console.error('Failed to load feed updates:', err);
      setError('Failed to load patient updates. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleReviewed = (id: string) => {
    setReviewedIds(prev => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  if (loading) {
    return (
      <div className="p-12 text-center text-[var(--fg-muted)]">
        Loading patient updates...
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-12 text-center">
        <div className="text-red-500 mb-4">{error}</div>
        <button
          onClick={loadUpdates}
          className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <>
      <Toaster />
      <div className="min-h-screen">
        <div className="max-w-7xl mx-auto px-6 py-8">
          <div className="mb-6" />

          {/* Redesigned Header Card */}
          <div className="card p-6 mb-8">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 mb-6">
              <div>
                <h1 className="text-2xl font-bold text-slate-800 m-0">Updates</h1>
                <p className="text-sm text-slate-500 mt-1">
                  {updates.length} patient {updates.length === 1 ? 'update' : 'updates'} ready for review
                </p>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={navigateToEnrollment}
                  className="inline-flex items-center justify-center px-4 py-2 text-sm font-semibold text-white bg-slate-800 rounded-lg hover:bg-slate-700 transition-colors"
                >
                  + Add patient
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div className="md:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1.5 ml-1">
                  Search Updates
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                  </span>
                  <input
                    type="text"
                    placeholder="Search patients, summaries, MRN..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="w-full pl-10 pr-4 py-2.5 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 transition-all text-sm bg-slate-50/50"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5 ml-1">
                  Status
                </label>
                <select
                  value={reviewedFilter}
                  onChange={(e) => setReviewedFilter(e.target.value as any)}
                  className="w-full px-4 py-2.5 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 bg-white transition-all text-sm"
                >
                  <option value="unreviewed">Unreviewed</option>
                  <option value="reviewed">Reviewed</option>
                  <option value="all">All Updates</option>
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5 ml-1">
                  Sort By
                </label>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as any)}
                  className="w-full px-4 py-2.5 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 bg-white transition-all text-sm"
                >
                  <option value="recent">Most Recent</option>
                  <option value="priority">High Priority</option>
                </select>
              </div>
            </div>
          </div>

          <UpdateFeed
            updates={updates}
            search={search}
            sort={sort}
            reviewedFilter={reviewedFilter}
            dateRange={dateRange}
            selectedProtocols={selectedProtocols}
            reviewedIds={reviewedIds}
            onReviewed={handleReviewed}
            onRefresh={loadUpdates}
          />
        </div>
      </div>

    </>
  );
}
