import { lazy, useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowLeft,
  Pencil,
  Phone,
  Mail,
  MessageSquare,
  CheckCircle2,
  IdCard,
  Sparkles,
  Activity,
  Headphones,
  FileText,
  AlertTriangle,
  PhoneOff,
  UserX,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';
import {
  api,
  getCallHistory,
  getCallRecordings,
  type Patient,
  type AIInteraction,
  type Message,
  type Transcript,
  type CallHistoryEntry,
  type CallRecording,
  type PatientStatusSummaryResponse,
  type TranscriptCitation,
} from '../api';
import { dashboardWS } from '../lib/dashboard-websocket';
import { callOutcomeLabel, callOutcomeTone } from '../lib/callOutcome';
import DiseaseEpisodeSection from '../components/DiseaseEpisodeSection';
import PatientProfileSummary from '../components/PatientProfileSummary';
import PatientNavigationCard from '../components/command-center/PatientNavigationCard';
import ProtocolCompletionCard from '../components/ProtocolCompletionCard';
import SendEmailModal from '../components/SendEmailModal';
import EditPatientModal from '../components/patients/EditPatientModal';
import PatientStatusSummaryPanel from '../components/PatientStatusSummaryPanel';
import TranscriptCitationDrawer from '../components/TranscriptCitationDrawer';
import SecureRecordingAudio from '../components/SecureRecordingAudio';
import { Avatar, ActionButton, PageShell, Spinner } from '../components/command-center/primitives';
import { initials } from '../lib/command-center/riskScoring';
import '../lib/command-center/tokens.css';

const DevPatientTestingPanel = import.meta.env.MODE === 'wcm'
  ? null
  : lazy(() => import('../components/patients/DevPatientTestingPanel'));
// Feedback capture ships everywhere, including WCM, where the dev Test Lab that
// used to host its button is disabled. Off the WCM build the Test Lab header
// still carries its own copy, so render this only where that one is absent.
const ClinicianInputCard = import.meta.env.MODE === 'wcm'
  ? lazy(() => import('../components/patients/ClinicianInputCard'))
  : null;
type TranscriptRecord = Transcript;

type ParsedCaseContext = Record<string, unknown> & {
  firstName?: string;
  first_name?: string;
  lastName?: string;
  last_name?: string;
  backgroundInfo?: string;
  caseManagerNotes?: string;
  socialContext?: string;
  summary?: string;
  gender?: string;
};

type DetailTab = 'summary' | 'conversations';

interface PatientDetailPageProps {
  patientId: string;
}

type ConversationItem =
  | {
      id: string;
      type: 'transcript';
      timestamp: string;
      transcript: TranscriptRecord;
      recording: CallRecording | null;
      call: CallHistoryEntry | null;
    }
  | {
      id: string;
      type: 'note';
      timestamp: string;
      note: AIInteraction;
    }
  | {
      id: string;
      type: 'message';
      timestamp: string;
      message: Message;
    }
  | {
      id: string;
      type: 'recording';
      timestamp: string;
      recording: CallRecording;
    }
  | {
      id: string;
      type: 'call';
      timestamp: string;
      call: CallHistoryEntry;
    };

const TAB_LABEL: Record<DetailTab, string> = {
  summary: 'Summary',
  conversations: 'Call History',
};

function normalizeTab(value: string | null): DetailTab {
  if (
    value === 'conversations' ||
    value === 'transcripts' ||
    value === 'care-notes' ||
    value === 'recordings'
  ) {
    return 'conversations';
  }
  // Journeys are auto-assigned by org/department on enrollment; the legacy
  // ?tab=journey link now lands on the summary.
  return 'summary';
}

function updateRoute(tab: DetailTab) {
  const url = new URL(window.location.href);
  url.searchParams.set('tab', tab);
  url.searchParams.delete('assign');

  window.history.replaceState({}, '', `${url.pathname}${url.search}`);
}

function formatTranscriptContent(content: unknown): { mainContent: string; aiActions: string[] } {
  if (typeof content !== 'string') {
    if (content == null) return { mainContent: '', aiActions: [] };
    try {
      return { mainContent: JSON.stringify(content), aiActions: [] };
    } catch {
      return { mainContent: String(content), aiActions: [] };
    }
  }

  const aiActionsMatch = content.match(/\[AI Actions: ([^\]]+)\]$/);
  if (aiActionsMatch) {
    return {
      mainContent: content.replace(/\n\n\[AI Actions: [^\]]+\]$/, '').trim(),
      aiActions: aiActionsMatch[1].split(', ').map((action) => action.trim()),
    };
  }

  return { mainContent: content, aiActions: [] };
}

function formatDisplayName(patient: Patient, parsedCaseContext: ParsedCaseContext | null, fallback: string): string {
  const firstName = patient.firstName || parsedCaseContext?.firstName || parsedCaseContext?.first_name;
  const lastName = patient.lastName || parsedCaseContext?.lastName || parsedCaseContext?.last_name;

  return [firstName, lastName].filter(Boolean).join(' ') || fallback;
}

function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return 'Not recorded';
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes <= 0) return `${remainder}s`;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return 'Not recorded';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function recordingStatusLabel(status: CallRecording['status']): string {
  switch (status) {
    case 'stored':
      return 'Ready';
    case 'pending':
      return 'Processing';
    case 'failed':
      return 'Failed';
    case 'absent':
      return 'No audio';
    default:
      return status;
  }
}

function recordingStatusTone(
  status: CallRecording['status']
): CSSProperties {
  switch (status) {
    case 'stored':
      return { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' };
    case 'pending':
      return { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' };
    case 'failed':
      return { background: 'var(--cc-red-bg, rgba(210,85,63,0.12))', color: 'var(--cc-red)' };
    case 'absent':
      return { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' };
    default:
      return { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' };
  }
}

function callOutcomeStyle(call: CallHistoryEntry): CSSProperties {
  switch (callOutcomeTone(call)) {
    case 'stable':
      return { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' };
    case 'watch':
      return { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' };
    case 'high':
      return { background: 'var(--cc-red-bg, rgba(210,85,63,0.12))', color: 'var(--cc-red)' };
    default:
      return { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' };
  }
}

/**
 * Inline error + retry for a non-fatal section fetch, so a failed load is
 * visibly distinct from a genuinely empty section.
 */
function SectionErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="cc-banner cc-banner--error items-center" role="alert">
      <AlertTriangle size={16} style={{ flexShrink: 0 }} aria-hidden />
      <p className="min-w-0 flex-1">{message}</p>
      <button type="button" onClick={onRetry} className="cc-btn cc-btn--sm shrink-0">
        Retry
      </button>
    </div>
  );
}

export default function PatientDetailPage({ patientId }: PatientDetailPageProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<DetailTab>('summary');
  const [showEmailModal, setShowEmailModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [patient, setPatient] = useState<Patient | null>(null);
  const [transcripts, setTranscripts] = useState<TranscriptRecord[]>([]);
  const [careNotes, setCareNotes] = useState<AIInteraction[]>([]);
  const [callHistory, setCallHistory] = useState<CallHistoryEntry[]>([]);
  const [recordings, setRecordings] = useState<CallRecording[]>([]);
  const [statusSummary, setStatusSummary] = useState<PatientStatusSummaryResponse | null>(null);
  const [activeCitation, setActiveCitation] = useState<TranscriptCitation | null>(null);
  const [citationDrawerOpen, setCitationDrawerOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedTranscriptId, setExpandedTranscriptId] = useState<string | null>(null);
  // Section-level errors so a failed fetch shows a retry affordance instead of
  // an empty list that's indistinguishable from "no data".
  const [careNotesError, setCareNotesError] = useState<string | null>(null);
  const [callHistoryError, setCallHistoryError] = useState<string | null>(null);
  const [recordingsError, setRecordingsError] = useState<string | null>(null);
  const [statusSummaryError, setStatusSummaryError] = useState<string | null>(null);
  const [protocolRefreshKey, setProtocolRefreshKey] = useState(0);
  const [enrollmentSuccess, setEnrollmentSuccess] = useState(false);
  const [enrollmentFirstCheckIn, setEnrollmentFirstCheckIn] = useState<string | null>(null);

  const syncStateFromUrl = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    const nextTab = normalizeTab(params.get('tab'));

    setActiveTab(nextTab);
    setEnrollmentSuccess(params.get('source') === 'enrollment');
    const firstCheckInAt = params.get('firstCheckInAt');
    setEnrollmentFirstCheckIn(
      firstCheckInAt
        ? new Date(firstCheckInAt).toLocaleString(undefined, {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })
        : null,
    );
  }, []);

  const loadCareNotes = useCallback(async () => {
    try {
      setCareNotesError(null);
      const notesResponse = await api.getCareNotes(patientId);
      setCareNotes(notesResponse.careNotes || []);
    } catch (noteError) {
      console.warn('Failed to fetch care notes', noteError);
      setCareNotes([]);
      setCareNotesError(
        noteError instanceof Error ? noteError.message : 'Failed to load care notes',
      );
    }
  }, [patientId]);

  const loadStatusSummary = useCallback(async () => {
    try {
      setStatusSummaryError(null);
      const response = await api.getPatientStatusSummary(patientId);
      setStatusSummary(response);
    } catch (summaryError) {
      console.warn('Failed to fetch patient status summary', summaryError);
      setStatusSummary(null);
      setStatusSummaryError(
        summaryError instanceof Error ? summaryError.message : 'Failed to load patient status summary',
      );
    }
  }, [patientId]);

  const loadRecordings = useCallback(async () => {
    try {
      setRecordingsError(null);
      const recordingsResponse = await getCallRecordings(patientId);
      setRecordings(recordingsResponse.recordings || []);
    } catch (recordingError) {
      console.warn('Failed to fetch call recordings', recordingError);
      setRecordings([]);
      setRecordingsError(
        recordingError instanceof Error ? recordingError.message : 'Failed to load call recordings',
      );
    }
  }, [patientId]);

  const loadCallHistory = useCallback(async () => {
    try {
      setCallHistoryError(null);
      const response = await getCallHistory(patientId);
      setCallHistory(response.calls || []);
    } catch (callHistoryLoadError) {
      console.warn('Failed to fetch call history', callHistoryLoadError);
      setCallHistory([]);
      setCallHistoryError(
        callHistoryLoadError instanceof Error ? callHistoryLoadError.message : 'Failed to load call history',
      );
    }
  }, [patientId]);

  const fetchPatientData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);

      const patientDetails = await api.getPatient(patientId);
      setPatient(patientDetails?.patient ?? null);
      setTranscripts(patientDetails?.transcripts || []);

      // Care notes and recordings are non-fatal: each surfaces its own error +
      // retry rather than failing the whole page.
      await Promise.all([
        loadCareNotes(),
        loadCallHistory(),
        loadRecordings(),
        loadStatusSummary(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load patient data');
    } finally {
      setLoading(false);
    }
  }, [patientId, loadCareNotes, loadCallHistory, loadRecordings, loadStatusSummary]);

  useEffect(() => {
    syncStateFromUrl();
    void fetchPatientData();
  }, [fetchPatientData, syncStateFromUrl]);

  useEffect(() => {
    const handlePopState = () => syncStateFromUrl();
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [syncStateFromUrl]);

  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // fallback handled inside dashboardWS
    });

    const unsubscribeTranscript = dashboardWS.on(
      'transcript:updated',
      (
        payload:
          | (TranscriptRecord & {
              patientId?: string | null;
              patient?: Patient | null;
            })
          | undefined
      ) => {
        if (!payload || payload.patientId !== patientId) {
          return;
        }

        setTranscripts((current) => {
          const existingIndex = current.findIndex((transcript) => transcript.id === payload.id);
          if (existingIndex === -1) {
            return [payload, ...current];
          }

          const next = [...current];
          next[existingIndex] = {
            ...next[existingIndex],
            ...payload,
          };
          return next;
        });

        if (payload.patient) {
          setPatient((current) =>
            current && current.id === payload.patientId
              ? {
                  ...current,
                  ...payload.patient,
                }
              : current
          );
        }

        void loadStatusSummary();
      }
    );

    return () => {
      unsubscribeTranscript();
    };
  }, [loadStatusSummary, patientId]);

  useEffect(() => {
    if (expandedTranscriptId && !transcripts.some((transcript) => transcript.id === expandedTranscriptId)) {
      setExpandedTranscriptId(null);
    }
  }, [expandedTranscriptId, transcripts]);

  const parsedCaseContext = useMemo(() => {
    if (!patient?.caseContext) return null;

    try {
      return (typeof patient.caseContext === 'string'
        ? JSON.parse(patient.caseContext)
        : patient.caseContext) as ParsedCaseContext;
    } catch (parseError) {
      console.warn('Failed to parse caseContext', parseError);
      return null;
    }
  }, [patient?.caseContext]);

  const displayName = useMemo(() => {
    if (!patient) return t('patient.unnamed');
    return formatDisplayName(patient, parsedCaseContext, t('patient.unnamed'));
  }, [parsedCaseContext, patient, t]);

  const preferredLanguage =
    patient?.language === 'es' ? t('language.spanish') : t('language.english');
  const medicalSummary =
    parsedCaseContext?.backgroundInfo ||
    parsedCaseContext?.caseManagerNotes ||
    parsedCaseContext?.socialContext ||
    parsedCaseContext?.summary ||
    'No medical summary available.';
  const gender = patient?.patientProfile?.gender || parsedCaseContext?.gender || 'Not recorded';
  const needsJourney = !patient?.status || patient.status === 'Not Assigned';
  const journeyStatus = needsJourney ? 'Journey Pending' : patient.status ?? 'Unknown';

  const conversationItems = useMemo<ConversationItem[]>(() => {
    const sortedTranscripts = [...transcripts].sort((left, right) => {
      const leftTs = new Date(left.startedAt || left.updatedAt || 0).getTime();
      const rightTs = new Date(right.startedAt || right.updatedAt || 0).getTime();
      return rightTs - leftTs;
    });
    const recordingByCallSid = new Map(recordings.map((recording) => [recording.callSid, recording] as const));
    const assignedRecordingIds = new Set<string>();
    const exactRecordingByTranscriptId = new Map<string, CallRecording>();
    const callByTranscriptId = new Map<string, CallHistoryEntry>();

    for (const entry of callHistory) {
      if (!entry.transcriptId || !entry.callSid) continue;
      callByTranscriptId.set(entry.transcriptId, entry);
      const recording = recordingByCallSid.get(entry.callSid);
      if (!recording) continue;
      exactRecordingByTranscriptId.set(entry.transcriptId, recording);
      assignedRecordingIds.add(recording.id);
    }

    const transcriptItems: ConversationItem[] = sortedTranscripts.map((transcript) => {
      const exactRecording = exactRecordingByTranscriptId.get(transcript.id);
      if (exactRecording) {
        return {
          id: `transcript-${transcript.id}`,
          type: 'transcript' as const,
          timestamp: transcript.startedAt || transcript.updatedAt || new Date().toISOString(),
          transcript,
          recording: exactRecording,
          call: callByTranscriptId.get(transcript.id) ?? null,
        };
      }

      const transcriptTs = new Date(transcript.startedAt || transcript.updatedAt || 0).getTime();
      const nearestRecording = recordings
        .filter((recording) => !assignedRecordingIds.has(recording.id))
        .map((recording) => ({
          recording,
          diffMs: Math.abs(new Date(recording.createdAt || recording.updatedAt || 0).getTime() - transcriptTs),
        }))
        .filter(({ diffMs }) => diffMs <= 15 * 60 * 1000)
        .sort((left, right) => left.diffMs - right.diffMs)[0]?.recording;

      if (nearestRecording) {
        assignedRecordingIds.add(nearestRecording.id);
      }

      return {
        id: `transcript-${transcript.id}`,
        type: 'transcript' as const,
        timestamp: transcript.startedAt || transcript.updatedAt || new Date().toISOString(),
        transcript,
        recording: nearestRecording || null,
        call: callByTranscriptId.get(transcript.id) ?? null,
      };
    });

    const transcriptIds = new Set(transcripts.map((transcript) => transcript.id));
    const callOnlyItems: ConversationItem[] = callHistory
      .filter((call) => !call.transcriptId || !transcriptIds.has(call.transcriptId))
      .map((call) => ({
        id: `call-${call.sessionId || call.callSid}`,
        type: 'call' as const,
        timestamp: call.createdAt,
        call,
      }));

    return [...transcriptItems, ...callOnlyItems].sort(
      (left, right) => new Date(right.timestamp).getTime() - new Date(left.timestamp).getTime()
    );
  }, [callHistory, recordings, transcripts]);

  const latestCareNote = useMemo<AIInteraction | null>(() => {
    if (careNotes.length === 0) return null;
    return [...careNotes].sort(
      (left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()
    )[0];
  }, [careNotes]);

  const latestTranscript = useMemo<TranscriptRecord | null>(() => {
    if (transcripts.length === 0) return null;
    return [...transcripts].sort((left, right) => {
      const leftTs = new Date(left.startedAt || left.updatedAt || 0).getTime();
      const rightTs = new Date(right.startedAt || right.updatedAt || 0).getTime();
      return rightTs - leftTs;
    })[0];
  }, [transcripts]);

  const latestInteraction = useMemo(() => {
    const noteText = latestCareNote?.summary?.trim() || '';

    let narrative = '';
    if (noteText) {
      narrative = noteText.split(/\n{2,}/)[0].trim();
    } else if (latestTranscript) {
      const firstUtterance = (latestTranscript.messages || []).find((message) => {
        const role = message.role || '';
        return role === 'user' && typeof message.content === 'string' && message.content.trim().length > 0;
      });
      if (firstUtterance && typeof firstUtterance.content === 'string') {
        narrative = `Patient said: "${firstUtterance.content.trim()}"`;
      }
    }

    if (!narrative) return null;

    const detailedLines: string[] = [];

    const headline = latestCareNote
        ? 'Care note generated'
        : 'Patient conversation';

    const timestampSource =
      latestCareNote?.createdAt ||
      latestTranscript?.startedAt ||
      latestTranscript?.updatedAt ||
      null;

    return {
      headline,
      narrative,
      detailedLines,
      timestamp: timestampSource ? new Date(timestampSource) : null,
    };
  }, [latestCareNote, latestTranscript]);

  const changeTab = (tab: DetailTab) => {
    setActiveTab(tab);
    updateRoute(tab);
  };

  if (loading) {
    return (
      <div className="cc-root cc-root--fill">
        <PageShell narrow>
          <div role="status" aria-label={t('patient.loading')}>
            <Spinner />
          </div>
        </PageShell>
      </div>
    );
  }

  if (error) {
    return (
      <div className="cc-root cc-root--fill">
        <PageShell narrow>
          <BackLink label={t('nav.back')} />
          <div className="cc-banner cc-banner--error" role="alert">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
            <p className="min-w-0 flex-1 break-words">{error}</p>
          </div>
        </PageShell>
      </div>
    );
  }

  if (!patient) {
    return (
      <div className="cc-root cc-root--fill">
        <PageShell narrow>
          <BackLink label={t('nav.back')} />
          <div className="cc-card cc-empty">
            <UserX size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
            <strong>{t('patient.notFound')}</strong>
          </div>
        </PageShell>
      </div>
    );
  }

  return (
    <div className="cc-root cc-root--fill">
      <PageShell narrow>
        <BackLink label={t('nav.back')} />

        {/* Header */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
          className="cc-card overflow-hidden"
        >
          <div
            className="flex flex-col gap-5 p-6 md:flex-row md:items-end md:justify-between"
            style={{ background: 'linear-gradient(135deg, rgba(167,207,242,0.28), transparent 60%)' }}
          >
            <div className="flex min-w-0 items-start gap-4">
              <Avatar text={initials(patient)} size={56} />
              <div className="min-w-0">
                <p className="cc-eyebrow">Patient Workspace</p>
                <div className="mt-1.5 flex min-w-0 items-center gap-2.5">
                  <h1 className="cc-display min-w-0 break-words" style={{ fontSize: 28, fontWeight: 600, lineHeight: 1.12, letterSpacing: '-0.02em' }}>
                    {displayName}
                  </h1>
                  <button
                    type="button"
                    onClick={() => setShowEditModal(true)}
                    title="Edit patient demographics"
                    aria-label="Edit patient demographics"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-all hover:-translate-y-0.5"
                    style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-card)', color: 'var(--cc-ink-soft)' }}
                  >
                    <Pencil size={14} />
                  </button>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                  <span className="inline-flex items-center gap-1.5">
                    <Phone size={13} style={{ color: 'var(--cc-sky-deep)' }} /> {patient.phone}
                  </span>
                  {patient.email && (
                    <>
                      <Dot />
                      <span className="inline-flex items-center gap-1.5">
                        <Mail size={13} style={{ color: 'var(--cc-sky-deep)' }} /> {patient.email}
                      </span>
                    </>
                  )}
                  <Dot />
                  <span>{preferredLanguage}</span>
                  <Dot />
                  <StatusPill label={journeyStatus} pending={needsJourney} />
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <ActionButton variant="primary" onClick={() => changeTab('conversations')}>
                <MessageSquare size={15} /> View Call History
              </ActionButton>
              <ActionButton
                variant="ghost"
                onClick={() => setShowEmailModal(true)}
                disabled={!patient.email}
              >
                <Mail size={15} /> Email
              </ActionButton>
            </div>
          </div>
        </motion.div>

        {/* Tabs */}
        <div role="tablist" aria-label="Patient sections" className="mt-6 flex items-center gap-2 border-b" style={{ borderColor: 'var(--cc-line)' }}>
          {(['summary', 'conversations'] as DetailTab[]).map((tab) => {
            const isActive = activeTab === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => changeTab(tab)}
                className="-mb-px min-h-[44px] rounded-t-lg px-4 text-[15px] font-semibold transition-colors hover:text-[var(--cc-ink)]"
                style={{
                  color: isActive ? 'var(--cc-sky-deep)' : 'var(--cc-ink-soft)',
                  borderBottom: isActive ? '2px solid var(--cc-sky-deep)' : '2px solid transparent',
                }}
              >
                {TAB_LABEL[tab]}
              </button>
            );
          })}
        </div>

        {/* Summary */}
        {activeTab === 'summary' && (
          <div className="mt-6 flex flex-col gap-6">
            {statusSummaryError && (
              <SectionErrorBanner
                message="Couldn't load the generated patient status summary. The fallback medical summary is still shown."
                onRetry={() => void loadStatusSummary()}
              />
            )}
            {enrollmentSuccess && (
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                className="cc-banner cc-banner--ok"
                role="status"
              >
                <CheckCircle2 size={18} style={{ color: 'var(--cc-green)', flexShrink: 0, marginTop: 2 }} aria-hidden />
                <p className="min-w-0 flex-1">
                  <span className="font-semibold">Enrolled.</span>{' '}
                  {enrollmentFirstCheckIn
                    ? `First check-in scheduled for ${enrollmentFirstCheckIn}.`
                    : 'The follow-up care journey is now active.'}
                </p>
              </motion.div>
            )}

            <div className="grid gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(320px,1fr)] lg:items-start">
              <div className="flex flex-col gap-6">
                {patient.diseasePhase && patient.diseasePhase !== 'unknown' && (
                  <DiseaseEpisodeSection
                    diseasePhase={patient.diseasePhase}
                    diseasePhaseSince={patient.diseasePhaseSince}
                  />
                )}

                <PatientStatusSummaryPanel
                  response={statusSummary}
                  fallbackSummary={medicalSummary}
                  journeyStatus={journeyStatus}
                  onOpenCitation={(citation) => {
                    setActiveCitation(citation);
                    setCitationDrawerOpen(true);
                  }}
                />

                <div className="cc-card p-6">
                  <ProtocolCompletionCard
                    key={protocolRefreshKey}
                    patientId={patientId}
                    patientStatus={patient.status}
                    onProtocolCancelled={async () => {
                      setProtocolRefreshKey((value) => value + 1);
                      await fetchPatientData();
                    }}
                  />
                </div>

                <div className="cc-card p-6">
                  <PatientNavigationCard patientId={patientId} />
                </div>

                <PatientProfileSummary
                  profile={parsedCaseContext || undefined}
                  patientName={displayName}
                />
              </div>

              <div className="flex flex-col gap-6">
                <Panel icon={<IdCard size={16} style={{ color: 'var(--cc-sky-deep)' }} />} title="Patient Snapshot">
                  <div className="grid gap-x-6 gap-y-3.5 [grid-template-columns:repeat(auto-fit,minmax(130px,1fr))]">
                    <Demo label="Journey Status" value={journeyStatus} />
                    <Demo label="Gender" value={gender} />
                    <Demo label="Language" value={preferredLanguage} />
                    <Demo
                      label="Discharge Date"
                      value={patient.dischargeDate ? new Date(patient.dischargeDate).toLocaleDateString() : undefined}
                    />
                    <Demo label="Created" value={new Date(patient.createdAt).toLocaleDateString()} />
                    <Demo
                      label="Last Contact"
                      value={patient.lastContactAt ? new Date(patient.lastContactAt).toLocaleString() : 'No outreach yet'}
                    />
                  </div>
                </Panel>

                <Panel icon={<Activity size={16} style={{ color: 'var(--cc-lavender-deep)' }} />} title="Workflow Notes">
                  <ul className="flex flex-col gap-2.5 text-sm leading-6" style={{ color: 'var(--cc-ink-soft)' }}>
                    <li>The care journey is assigned automatically from the patient&rsquo;s health system and department at enrollment.</li>
                    <li>Call History keeps each conversation in its own transcript view instead of one long merged feed.</li>
                    <li>Open any call history item to read the transcript and, when available, listen to the matching recording.</li>
                  </ul>
                </Panel>
              </div>
            </div>

            {DevPatientTestingPanel ? <DevPatientTestingPanel patientId={patientId} /> : null}
            {ClinicianInputCard ? <ClinicianInputCard patientId={patientId} /> : null}
          </div>
        )}

        {/* Call History */}
        {activeTab === 'conversations' && (
          <div className="mt-6 flex flex-col gap-6">
            {callHistoryError && (
              <SectionErrorBanner
                message="Couldn't load the call history links. Recordings may still be matched by timestamp below."
                onRetry={() => void loadCallHistory()}
              />
            )}
            {recordingsError && (
              <SectionErrorBanner
                message="Couldn't load call recordings. Transcript history is still available below."
                onRetry={() => void loadRecordings()}
              />
            )}
            {latestInteraction && (
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
                className="cc-card overflow-hidden"
              >
                <div className="p-6" style={{ background: 'linear-gradient(135deg, rgba(187,186,217,0.22), transparent 60%)' }}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Sparkles size={16} style={{ color: 'var(--cc-lavender-deep)' }} />
                      <p className="cc-eyebrow">Latest Interaction</p>
                    </div>
                    {latestInteraction.timestamp && (
                      <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                        {latestInteraction.timestamp.toLocaleString()}
                      </span>
                    )}
                  </div>
                  <h2 className="cc-display mt-3 break-words" style={{ fontSize: 20, fontWeight: 600, lineHeight: 1.25 }}>
                    {latestInteraction.headline}
                  </h2>
                  <p className="mt-3 whitespace-pre-line text-[15px] leading-7" style={{ color: 'var(--cc-ink)' }}>
                    {latestInteraction.narrative}
                  </p>
                  {latestInteraction.detailedLines.length > 0 && (
                    <div className="mt-5 pt-5" style={{ borderTop: '1px solid var(--cc-line)' }}>
                      <p className="cc-eyebrow">Key facts for the care team</p>
                      <ul className="mt-3 flex flex-col gap-2 text-sm leading-7" style={{ color: 'var(--cc-ink)' }}>
                        {latestInteraction.detailedLines.map((line, index) => (
                          <li key={`latest-line-${index}`} className="whitespace-pre-line">
                            {line}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </motion.div>
            )}

            {conversationItems.length === 0 && careNotesError ? (
              // A fetch error already collapsed care notes to an empty list.
              // Don't claim "nothing recorded yet" — that's misleading on a
              // failure. The error banner above explains it and offers Retry.
              <div className="cc-card cc-empty" role="alert">
                <AlertTriangle size={28} style={{ color: 'var(--cc-red)' }} aria-hidden />
                <strong>Couldn't load this patient's conversations.</strong>
                <p>This is a loading error, not an empty history. Use Retry above to try again.</p>
              </div>
            ) : conversationItems.length === 0 ? (
              <div className="cc-card cc-empty">
                <PhoneOff size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                <strong>No call history recorded yet.</strong>
                <p>Completed calls will appear here as individual transcript entries.</p>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                {conversationItems.map((item) => {
                  if (item.type === 'call') {
                    const call = item.call;
                    return (
                      <div key={item.id} className="cc-card p-6">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <Tag tone="peach">Call attempt</Tag>
                            <span
                              className="rounded-full px-2.5 py-1 text-xs font-semibold"
                              style={callOutcomeStyle(call)}
                            >
                              {callOutcomeLabel(call)}
                            </span>
                            {call.direction && <Tag>{call.direction === 'outbound' ? 'Outbound' : 'Inbound'}</Tag>}
                          </div>
                          <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            {new Date(item.timestamp).toLocaleString()}
                          </span>
                        </div>
                        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 rounded-xl p-4 text-sm" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>
                          <span><strong style={{ color: 'var(--cc-ink)' }}>Duration:</strong> {formatDuration(call.duration)}</span>
                          {call.callSid && (
                            <span className="min-w-0"><strong style={{ color: 'var(--cc-ink)' }}>Call SID:</strong> <span className="cc-mono break-all text-xs">{call.callSid}</span></span>
                          )}
                          {call.endDetail && callOutcomeTone(call) === 'high' && (
                            <span><strong style={{ color: 'var(--cc-ink)' }}>Operational detail:</strong> {call.endDetail}</span>
                          )}
                        </div>
                        <p className="mt-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                          No patient conversation transcript was captured for this attempt.
                        </p>
                      </div>
                    );
                  }

                  if (item.type === 'message') {
                    const message = item.message;
                    const isOutbound = message.direction === 'outbound';
                    const channelLabel =
                      message.channel === 'email' ? 'Email' : message.channel === 'voice' ? 'Voice' : 'SMS';

                    return (
                      <div key={item.id} className="cc-card p-6">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-2">
                            <Tag tone="sky">{channelLabel}</Tag>
                            <Tag>{isOutbound ? 'Outbound' : 'Inbound'}</Tag>
                          </div>
                          <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            {new Date(item.timestamp).toLocaleString()}
                          </span>
                        </div>

                        <div className="mt-4 rounded-xl p-4" style={{ background: 'var(--cc-paper-2)' }}>
                          <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                            <span>
                              <strong style={{ color: 'var(--cc-ink)' }}>From:</strong>{' '}
                              {isOutbound ? message.sentByDisplay || 'Care Team' : 'Patient'}
                            </span>
                            {message.recipientAddress && (
                              <span>
                                <strong style={{ color: 'var(--cc-ink)' }}>To:</strong> {message.recipientAddress}
                              </span>
                            )}
                          </div>
                          {message.subject && (
                            <div className="mt-3 text-sm">
                              <strong style={{ color: 'var(--cc-ink)' }}>Subject:</strong>{' '}
                              <span style={{ color: 'var(--cc-ink)' }}>{message.subject}</span>
                            </div>
                          )}
                          <p className="mt-3 whitespace-pre-wrap text-sm leading-6" style={{ color: 'var(--cc-ink)' }}>
                            {message.body || 'No message content captured.'}
                          </p>
                          {message.providerMessageId && (
                            <div className="cc-mono mt-4 break-all text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                              Provider ID: {message.providerMessageId}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  if (item.type === 'note') {
                    const note = item.note;

                    return (
                      <div key={item.id} className="cc-card p-6">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-2">
                            <Tag tone="lavender">Care Note</Tag>
                            <Tag>{note.channel === 'voice' ? 'Voice' : 'SMS'}</Tag>
                          </div>
                          <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            {new Date(note.createdAt).toLocaleString()}
                          </span>
                        </div>
                        <div className="mt-4 rounded-xl p-4" style={{ background: 'var(--cc-paper-2)' }}>
                          <pre className="whitespace-pre-wrap font-sans text-sm leading-6" style={{ color: 'var(--cc-ink)' }}>
                            {note.summary || 'No generated note text available.'}
                          </pre>
                        </div>
                      </div>
                    );
                  }

                  if (item.type === 'recording') {
                    const recording = item.recording;
                    const canPlay = recording.status === 'stored' && !!recording.playbackPath;

                    return (
                      <div key={item.id} className="cc-card p-6">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-2">
                            <Tag tone="peach">Voice Recording</Tag>
                            <span
                              className="rounded-full px-2.5 py-1 text-xs font-semibold"
                              style={recordingStatusTone(recording.status)}
                            >
                              {recordingStatusLabel(recording.status)}
                            </span>
                          </div>
                          <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            {new Date(item.timestamp).toLocaleString()}
                          </span>
                        </div>

                        <div className="mt-4 rounded-xl p-4" style={{ background: 'var(--cc-paper-2)' }}>
                          <div className="flex flex-wrap gap-x-6 gap-y-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                            <span className="inline-flex items-center gap-2">
                              <Headphones size={14} style={{ color: 'var(--cc-lavender-deep)' }} />
                              <strong style={{ color: 'var(--cc-ink)' }}>Duration:</strong> {formatDuration(recording.durationSec)}
                            </span>
                            <span>
                              <strong style={{ color: 'var(--cc-ink)' }}>File Size:</strong> {formatFileSize(recording.sizeBytes)}
                            </span>
                            <span className="min-w-0">
                              <strong style={{ color: 'var(--cc-ink)' }}>Call SID:</strong>{' '}
                              <span className="cc-mono break-all text-xs">{recording.callSid}</span>
                            </span>
                          </div>

                          {canPlay ? (
                            <div className="mt-4 pt-4" style={{ borderTop: '1px solid var(--cc-line)' }}>
                              <SecureRecordingAudio recording={recording} className="w-full" />
                            </div>
                          ) : (
                            <p className="mt-4 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                              {recording.status === 'pending'
                                ? 'Recording is still being processed. Refresh to check again.'
                                : recording.status === 'absent'
                                  ? 'Twilio did not capture audio for this call.'
                                  : 'Recording is unavailable.'}
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  }

                  const transcriptMessages = (item.transcript.messages || []).filter((message) => message.role !== 'system');
                  const isExpanded = expandedTranscriptId === item.transcript.id;
                  const startedAtLabel = item.transcript.startedAt
                    ? new Date(item.transcript.startedAt).toLocaleString()
                    : 'Start time unavailable';
                  const previewText =
                    transcriptMessages.find((message) => message.role === 'assistant' || message.role === 'user')?.content ||
                    'No visible messages in this conversation.';
                  const transcriptRecording = item.recording;
                  const canPlayRecording = !!transcriptRecording?.playbackPath && transcriptRecording.status === 'stored';
                  const highlights = statusSummary?.highlightsByTranscriptId?.[item.transcript.id] || [];

                  return (
                    <div key={item.id} className="cc-card p-6">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <Tag tone="peach">Call History</Tag>
                          {item.call && (
                            <span
                              className="rounded-full px-2.5 py-1 text-xs font-semibold"
                              style={callOutcomeStyle(item.call)}
                            >
                              {callOutcomeLabel(item.call)}
                            </span>
                          )}
                          <Tag>{transcriptMessages.length} messages</Tag>
                          <Tag>{item.transcript.channel === 'voice' ? 'Voice' : item.transcript.channel === 'sms' ? 'SMS' : item.transcript.channel || 'Conversation'}</Tag>
                        </div>
                        <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                          {startedAtLabel}
                        </span>
                      </div>

                      <div className="mt-4 flex items-start justify-between gap-4">
                        <p className="line-clamp-2 min-w-0 max-w-[780px] flex-1 text-sm leading-6" style={{ color: 'var(--cc-ink-soft)' }}>
                          {previewText}
                        </p>
                        <button
                          type="button"
                          onClick={() => setExpandedTranscriptId(isExpanded ? null : item.transcript.id)}
                          aria-expanded={isExpanded}
                          className="cc-btn cc-btn--sm shrink-0"
                          style={{ minHeight: 40 }}
                        >
                          {isExpanded ? 'Hide' : 'View'}
                        </button>
                      </div>

                      {highlights.length > 0 && (
                        <div className="mt-4 rounded-xl border p-4" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}>
                          <div className="mb-3 flex items-center gap-2">
                            <Sparkles size={14} style={{ color: 'var(--cc-lavender-deep)' }} />
                            <p className="cc-eyebrow">Call highlights</p>
                          </div>
                          <div className="grid gap-3 md:grid-cols-2">
                            {highlights.map((highlight, index) => {
                              const citation = highlight.citations?.[0];
                              return (
                                <div key={`${item.transcript.id}-highlight-${index}`} className="rounded-xl p-4" style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-card)' }}>
                                  <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                      <p className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                                        {highlight.title}
                                      </p>
                                      <p className="mt-1 text-sm leading-6" style={{ color: 'var(--cc-ink-soft)' }}>
                                        {highlight.summary}
                                      </p>
                                    </div>
                                    {citation && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setActiveCitation(citation);
                                          setCitationDrawerOpen(true);
                                        }}
                                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition"
                                        title="Open evidence"
                                        aria-label="Open evidence"
                                        style={{ background: 'rgba(167,207,242,0.26)', color: 'var(--cc-sky-deep)' }}
                                      >
                                        <FileText size={14} />
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {isExpanded && (
                        <div className="mt-5 flex flex-col gap-4 border-t pt-5" style={{ borderColor: 'var(--cc-line)' }}>
                          <div
                            className="rounded-xl p-4"
                            style={{ background: 'var(--cc-paper-2)', border: '1px solid var(--cc-line)' }}
                          >
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-3">
                              <div
                                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                                style={{ background: 'rgba(187,186,217,0.28)', color: 'var(--cc-lavender-deep)' }}
                              >
                                <Headphones size={15} />
                              </div>
                              <div className="min-w-0">
                                <p className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                                  Recording
                                </p>
                                {transcriptRecording ? (
                                  <p className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                                    {formatDuration(transcriptRecording.durationSec)} • {formatFileSize(transcriptRecording.sizeBytes)} • {startedAtLabel}
                                  </p>
                                ) : (
                                  <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                                    No matching recording found for this transcript.
                                  </p>
                                )}
                              </div>
                            </div>
                            {transcriptRecording && (
                              <span
                                className="rounded-full px-2.5 py-1 text-xs font-semibold"
                                style={recordingStatusTone(transcriptRecording.status)}
                              >
                                {recordingStatusLabel(transcriptRecording.status)}
                              </span>
                            )}
                          </div>

                          {transcriptRecording ? (
                            canPlayRecording ? (
                              <div className="mt-4 pt-4" style={{ borderTop: '1px solid var(--cc-line)' }}>
                                <SecureRecordingAudio recording={transcriptRecording} className="w-full" />
                              </div>
                            ) : (
                              <p className="mt-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                                {transcriptRecording.status === 'pending'
                                  ? 'Recording is still being processed. Refresh to check again.'
                                  : transcriptRecording.status === 'absent'
                                    ? 'Twilio did not capture audio for this call.'
                                    : 'Recording is unavailable for playback.'}
                              </p>
                            )
                          ) : null}
                          </div>

                          <div className="flex flex-col gap-3">
                            {transcriptMessages.length === 0 ? (
                              <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>No visible messages in this conversation.</p>
                            ) : (
                              transcriptMessages.map((message, index) => {
                                const { mainContent, aiActions } = formatTranscriptContent(message.content);
                                const isPatient = message.role === 'user';

                                return (
                                  <div
                                    key={`${item.id}-${index}`}
                                    className="rounded-xl p-4"
                                    style={{
                                      background: isPatient ? 'rgba(167,207,242,0.22)' : 'var(--cc-paper-2)',
                                      border: '1px solid var(--cc-line)',
                                    }}
                                  >
                                    <span className="cc-eyebrow">{isPatient ? 'Patient' : 'Heather'}</span>
                                    <p className="mt-2 break-words text-[15px] leading-7" style={{ color: 'var(--cc-ink)' }}>
                                      {mainContent || 'No content captured.'}
                                    </p>
                                    {aiActions.length > 0 && (
                                      <div className="mt-3 flex flex-wrap gap-2">
                                        {aiActions.map((action) => (
                                          <span
                                            key={action}
                                            className="rounded-full px-2.5 py-1 text-xs font-medium"
                                            style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}
                                          >
                                            {action}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </PageShell>

      {showEmailModal && patient.email && (
        <SendEmailModal
          patient={patient}
          onClose={() => setShowEmailModal(false)}
          onSend={() => {
            setShowEmailModal(false);
            void fetchPatientData();
          }}
        />
      )}

      {showEditModal && (
        <EditPatientModal
          patient={patient}
          onClose={() => setShowEditModal(false)}
          onSaved={(updated) => {
            setPatient((current) => (current ? { ...current, ...updated } : updated));
            setShowEditModal(false);
            void fetchPatientData();
          }}
        />
      )}

      <TranscriptCitationDrawer
        open={citationDrawerOpen}
        transcripts={transcripts}
        citation={activeCitation}
        onClose={() => setCitationDrawerOpen(false)}
      />
    </div>
  );
}

function BackLink({ label }: { label: string }) {
  return (
    <button
      type="button"
      onClick={() => window.history.back()}
      className="mb-4 inline-flex min-h-[40px] items-center gap-2 text-sm font-semibold transition-colors hover:text-[var(--cc-ink)]"
      style={{ color: 'var(--cc-ink-soft)' }}
    >
      <ArrowLeft size={16} aria-hidden /> {label}
    </button>
  );
}

function Dot() {
  return <span style={{ color: 'var(--cc-line-strong)' }}>•</span>;
}

function StatusPill({ label, pending }: { label: string; pending: boolean }) {
  return (
    <span
      className="rounded-full px-2.5 py-0.5 text-xs font-semibold"
      style={
        pending
          ? { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' }
          : { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }
      }
    >
      {label}
    </span>
  );
}

function Tag({ children, tone }: { children: ReactNode; tone?: 'sky' | 'lavender' | 'peach' }) {
  const tones: Record<string, CSSProperties> = {
    sky: { background: 'rgba(167,207,242,0.32)', color: 'var(--cc-sky-deep)' },
    lavender: { background: 'rgba(187,186,217,0.3)', color: 'var(--cc-lavender-deep)' },
    peach: { background: 'rgba(251,186,170,0.32)', color: '#8c4a38' },
    neutral: { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' },
  };
  return (
    <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={tones[tone || 'neutral']}>
      {children}
    </span>
  );
}

function Demo({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0">
      <div className="cc-eyebrow mb-0.5">{label}</div>
      <p className="break-words text-[15px] font-medium" style={{ color: value ? 'var(--cc-ink)' : 'var(--cc-ink-soft)' }}>
        {value || 'Not recorded'}
      </p>
    </div>
  );
}

function Panel({
  icon,
  title,
  action,
  children,
}: {
  icon: ReactNode;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-6"
    >
      <div className="mb-4 flex items-center gap-2">
        {icon}
        <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600 }}>{title}</h3>
        {action}
      </div>
      {children}
    </motion.div>
  );
}
