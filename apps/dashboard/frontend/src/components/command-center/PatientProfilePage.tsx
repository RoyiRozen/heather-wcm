/**
 * Care Team Command Center — full Patient Profile page.
 * Opened from the queue / summary rail. Bold, well-organized clinical profile
 * wired to api.getPatient + memory summaries + medications.
 */
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeft,
  Phone,
  MessageSquare,
  Sparkles,
  Pill,
  Bell,
  Send,
  X,
  Pencil,
  Plus,
  IdCard,
  FileText,
  ChevronRight,
  CheckCircle2,
  AlertTriangle,
  PhoneOff,
  LoaderCircle,
  Clock,
} from 'lucide-react';
import {
  api,
  initiateCall,
  sendMessageToPatient,
  fetchMedications,
  getPatientProtocols,
  getEdTransitionsStatus,
  startEdIntroSession,
  startEdTeachBackSession,
  type Escalation,
  type Medication,
  type AIInteraction,
  type Patient,
  type PatientMemoryTopicSummary,
  type PatientMemoryTopic,
  type Transcript,
  type TranscriptMessage,
  type ProductionCallEscalationMode,
  type ProductionCallNoiseReduction,
  type CallHistoryEntry,
  type PatientCallSummaryEntry,
  type CallSummaryItem,
  type CallSummaryTopic,
} from '../../api';
import {
  formatLastTaken,
  formatSchedule,
  groupMedicationsByPurpose,
  medicationNameParts,
  scheduleTimeOfDay,
} from '../../lib/medication-display';
import {
  buildCallNumbers,
  formatAlertOrigin,
  stripVerboseDates,
  summarizeAlerts,
} from '../../lib/command-center/alertSummary';
import { shouldThrottleCall, clearCallThrottle } from '../../lib/callGuard';
import { findActiveCall } from '../../lib/command-center/activeCall';
import { startInEdTeachBack } from '../../lib/command-center/startTeachBack';
import { teachBackCardArm, teachBackCardCopy } from '../../lib/command-center/teachBackCardCopy';
import { dashboardWS } from '../../lib/dashboard-websocket';
import '../../lib/command-center/tokens.css';
import { assessRisk, initials, patientName, type RiskTier } from '../../lib/command-center/riskScoring';
import { careTeamEditsOf, deriveDemographics, buildMedicalSummary, splitDiagnoses } from '../../lib/command-center/patientData';
import EditPatientModal, { type EditPatientView } from '../patients/EditPatientModal';
import EditMedicationModal from '../patients/EditMedicationModal';
import { Avatar, RiskPill, ActionButton, Spinner, PageShell, tierColor } from './primitives';
import { NO_TEXTS_BADGE, patientAsksNoTexts } from '../../lib/command-center/edSafetyOps';
import CareNoteSummary from './CareNoteSummary';
import EscalationContactsCard from './EscalationContactsCard';
import AppointmentsCard from './AppointmentsCard';
import SdohPatientSection from './SdohPatientSection';
import DischargePlanCard from './DischargePlanCard';
import DischargeDocumentCard from './DischargeDocumentCard';
import DischargePhotosSection from './DischargePhotosSection';
import PatientSummariesSection from './PatientSummariesSection';
import PatientNavigationCard from './PatientNavigationCard';
import CadenceRecommendationCard from './CadenceRecommendationCard';
import ComprehensionCard from './ComprehensionCard';
import { EdEpisodePanel } from './EdEpisodePanel';
import LiveReasoningPane from './LiveReasoningPane';
import CallTaskChecklist from './CallTaskChecklist';
import { NextCallPromptButton, PromptViewer, ThinkingColumn, useCallThinking, useThinkingCounts } from './CallThinking';
import NurseLineCard from './NurseLineCard';
import LiveCallHints from './LiveCallHints';
import LiveCallSupervisionCard from './LiveCallSupervisionCard';
import SymptomCheckChip from './SymptomCheckChip';
import HeatherHandledStrip from './HeatherHandledStrip';
import PatientEpisodeSection from './PatientEpisodeSection';
import HeatherActivityTimeline from './HeatherActivityTimeline';
import JournalTabs, { type JournalTabId } from './JournalTabs';
import StageTimeline from './StageTimeline';
import RestartJourneyButton from './RestartJourneyButton';
import OutreachStopControl from './OutreachStopControl';
import CallRecordingsSection from '../patients/CallRecordingsSection';
import CopyTranscriptButton from '../CopyTranscriptButton';
import { TranscriptBubble } from '../transcript/TranscriptBubble';
import CallIdChip from '../CallIdChip';
import { useTelephony } from '../../lib/telephony';
import { callOutcomeLabel, callOutcomeTone, callReachedPatient } from '../../lib/callOutcome';

const DevPatientTestingPanel = import.meta.env.MODE === 'wcm'
  ? null
  : lazy(() => import('../patients/DevPatientTestingPanel'));
// Fast-forward the patient's clock to test scheduled calls without waiting real
// time. Dev-only surface, hidden in WCM/pilot builds just like the Test Lab.
const SimulatedTimeBar = import.meta.env.MODE === 'wcm'
  ? null
  : lazy(() => import('../patients/SimulatedTimeBar'));
// Feedback capture ships everywhere, including WCM, where the dev Test Lab that
// used to host its button is disabled. Off the WCM build the Test Lab header
// still carries its own copy, so render this only where that one is absent.
const ClinicianInputCard = import.meta.env.MODE === 'wcm'
  ? lazy(() => import('../patients/ClinicianInputCard'))
  : null;
const TranscriptReviewRubric = import.meta.env.MODE === 'wcm'
  ? null
  : lazy(() => import('./TranscriptReviewRubric'));

const TOPIC_LABEL: Record<PatientMemoryTopic, string> = {
  medications: 'Meds',
  weight: 'Weight',
  symptoms: 'Symptoms',
  diet: 'Diet',
  activity: 'Activity',
  sdoh: 'SDoH',
  caregiver: 'Caregiver',
  communication: 'Communication',
  goals: 'Goals',
  scheduling: 'Scheduling',
  other: 'Other',
};

/**
 * Medications shown before the panel collapses behind "Show all". This used to be
 * a bare slice(0, 8) with nothing indicating more existed, so a patient on a full
 * heart-failure regimen silently lost the tail of their list.
 */
const ED_TEACHBACK_7DAY_PRESET = 'ed_teachback_7day';
const ED_TEACHBACK_ONLY_PRESET = 'ed_teachback_only';
const ED_TRANSITIONS_7DAY_PRESET = 'ed_transitions_7day';

function useEdTransitionsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getEdTransitionsStatus()
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

const MED_PREVIEW_COUNT = 8;

/** Open alerts shown per severity column before "Show all" is offered. */
const ALERT_PREVIEW_COUNT = 3;

function memoryDetailText(detail: string | { label?: string; value?: string } | null | undefined): string {
  if (!detail) return '';
  if (typeof detail === 'string') return detail;
  const label = typeof detail.label === 'string' ? detail.label.trim() : '';
  const value = typeof detail.value === 'string' ? detail.value.trim() : '';
  if (label && value) return `${label}: ${value}`;
  return label || value;
}

/** Page-scoped token override — see the root element of PatientProfilePage. */
const PROFILE_TOKENS = { '--cc-paper-2': '#f1f3f5' } as React.CSSProperties;

function navigate(path: string) {
  window.history.pushState({}, '', path);
}

/**
 * Whether a person actually picked up, shown next to the outcome label.
 *
 * The outcome alone does not answer it: "Completed conversation" and "Patient
 * ended call early" both mean someone answered, "Voicemail" means the machine
 * did. Renders nothing while the answer is genuinely unknown — a ringing call
 * is not a call that failed to reach anyone.
 */
function ReachedPill({ call }: { call: CallHistoryEntry }) {
  const reached = callReachedPatient(call);
  if (reached === null) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold"
      style={
        reached
          ? { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }
          : { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }
      }
      title={reached ? 'The patient answered this call' : 'The patient did not answer this call'}
    >
      {reached ? <CheckCircle2 size={12} /> : <PhoneOff size={12} />}
      {reached ? 'Reached' : 'Not reached'}
    </span>
  );
}

function outcomePillStyle(call: CallHistoryEntry) {
  switch (callOutcomeTone(call)) {
    case 'stable':
      return { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' };
    case 'watch':
      return { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' };
    case 'high':
      return { background: 'var(--cc-red-bg)', color: 'var(--cc-red)' };
    default:
      return { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' };
  }
}

// Labels + order match the Test Lab's SummaryBody exactly, so the dashboard
// renders a call note identically to how it reads in the Test Lab.
const SUMMARY_TOPIC_LABELS: Record<CallSummaryTopic, string> = {
  symptoms: 'Symptoms',
  weight: 'Weight',
  medications: 'Medications',
  appointments: 'Appointments',
  fluids_sodium: 'Fluids / sodium',
  misc: 'Before wrap-up',
};
const SUMMARY_TOPIC_ORDER: CallSummaryTopic[] = [
  'symptoms',
  'weight',
  'medications',
  'appointments',
  'fluids_sodium',
  'misc',
];

/** The day key + label for a summary — protocol day when known, else its date. */
function summaryDayKey(s: PatientCallSummaryEntry): string {
  return s.protocolDay != null
    ? `d${s.protocolDay}`
    : s.effectiveDay ?? new Date(s.generatedAt).toISOString().slice(0, 10);
}
function summaryDayLabel(s: PatientCallSummaryEntry): string {
  return s.protocolDay != null
    ? `Day ${s.protocolDay}`
    : s.effectiveDay ?? new Date(s.generatedAt).toLocaleDateString();
}

/**
 * Renders one call's note exactly like the Test Lab's SummaryBody: the prose,
 * then its topic-tagged breakdown ("Carried forward · raised at") with OPEN
 * badges on open loops, then the written-at footer.
 */
function CallSummaryBody({ entry }: { entry: PatientCallSummaryEntry }) {
  const ordered: CallSummaryItem[] = [...(entry.structured?.items ?? [])].sort(
    (a, b) => SUMMARY_TOPIC_ORDER.indexOf(a.topic) - SUMMARY_TOPIC_ORDER.indexOf(b.topic)
  );
  const written = new Date(entry.generatedAt).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return (
    <div className="mt-1">
      {ordered.length > 0 && (
        <div>
          {/* One grid for the whole list so every row shares the same three
              tracks: topic tag | detail | status. The tag column sizes to the
              widest tag, the OPEN pill is always right-aligned, and a long
              detail wraps inside its own track instead of pushing the pill
              onto a line of its own. */}
          <ul
            className="mt-2 grid items-start gap-x-3"
            style={{ gridTemplateColumns: 'max-content minmax(0,1fr) max-content' }}
          >
            {ordered.map((item, index) => (
              <li
                key={index}
                className="col-span-3 grid items-start gap-x-3 border-b py-2.5 last:border-0"
                style={{ gridTemplateColumns: 'subgrid', borderColor: 'var(--cc-line)' }}
              >
                <span
                  className="mt-0.5 justify-self-start whitespace-nowrap rounded-full px-2.5 py-0.5 text-[13px] font-semibold"
                  style={{
                    background: item.topic === 'misc' ? '#F8EADB' : 'var(--cc-sky-bg)',
                    color: item.topic === 'misc' ? '#8F5F31' : 'var(--cc-sky-deeper)',
                  }}
                >
                  {SUMMARY_TOPIC_LABELS[item.topic]}
                </span>
                <span className="min-w-0 break-words text-[15px] leading-normal" style={{ color: 'var(--cc-ink)' }}>
                  {item.detail}
                </span>
                {item.openLoop ? (
                  <span
                    className="mt-0.5 justify-self-end rounded-full px-2.5 py-0.5 text-xs font-semibold tracking-wide"
                    style={{ background: '#FBE7E0', color: '#D2553F' }}
                  >
                    OPEN
                  </span>
                ) : (
                  <span aria-hidden="true" />
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div
        className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[13px]"
        style={{ color: 'var(--cc-ink-soft)' }}
      >
        <span>{written}</span>
      </div>
    </div>
  );
}

/**
 * Patient summary — the per-call note Heather wrote, exactly what the Test Lab
 * shows, with a day-selector across the top for each day that had a call. Empty
 * state when the patient has no summary yet. Replaces the Clinical concerns card.
 * While a call is running, "Live now" hints sit on top (FEATURE_LIVE_CALL_HINTS,
 * self-hiding).
 */
function PatientSummaryCard({ patientId, summaries }: { patientId: string; summaries: PatientCallSummaryEntry[] }) {
  // One entry per day — the latest call of that day wins.
  const days = useMemo(() => {
    const byKey = new Map<string, PatientCallSummaryEntry>();
    for (const s of summaries) {
      const key = summaryDayKey(s);
      const existing = byKey.get(key);
      if (!existing || new Date(s.generatedAt).getTime() > new Date(existing.generatedAt).getTime()) {
        byKey.set(key, s);
      }
    }
    return [...byKey.values()].sort((a, b) => {
      if (a.protocolDay != null && b.protocolDay != null) return a.protocolDay - b.protocolDay;
      return new Date(a.generatedAt).getTime() - new Date(b.generatedAt).getTime();
    });
  }, [summaries]);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const activeKey =
    selectedKey && days.some((d) => summaryDayKey(d) === selectedKey)
      ? selectedKey
      : days.length > 0
        ? summaryDayKey(days[days.length - 1])
        : null;
  const active = days.find((d) => summaryDayKey(d) === activeKey) ?? null;

  return (
    <Panel
      icon={<FileText size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
      title="Patient summary"
      sub={days.length ? `${days.length} ${days.length === 1 ? 'day' : 'days'}` : ''}
      collapsibleId="patient-summary"
    >
      <LiveCallHints patientId={patientId} />
      {/* FEATURE_SYMPTOM_CHECK: "Checking: chest pain, question 2 of up to 7"; self-hiding. */}
      <SymptomCheckChip patientId={patientId} />
      {days.length === 0 ? (
        <p className="text-[15px]" style={{ color: 'var(--cc-ink-soft)' }}>
          No summary yet. Nothing has been captured from a call.
        </p>
      ) : (
        <>
          {/* Day selector — one pill per day that had a call. Sky outline marks the
              selected day (brand rule: neutral Sky selection, no colored strokes). */}
          {/* px/py give the active pill's 1px sky outline room; without it the
              first (Day 0) pill's outline was clipped by the scroll container. */}
          <div className="mb-3 flex gap-1.5 overflow-x-auto px-0.5 py-1">
            {days.map((d) => {
              const key = summaryDayKey(d);
              const isActive = key === activeKey;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setSelectedKey(key)}
                  className="shrink-0 rounded-full px-3.5 py-1.5 text-sm font-semibold transition"
                  style={
                    isActive
                      ? {
                          background: 'var(--cc-sky-bg)',
                          color: 'var(--cc-sky-deep)',
                          outline: '1px solid var(--cc-sky)',
                        }
                      : { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }
                  }
                >
                  {summaryDayLabel(d)}
                </button>
              );
            })}
          </div>
          {active && <CallSummaryBody entry={active} />}
        </>
      )}
    </Panel>
  );
}

export default function PatientProfilePage({ patientId }: { patientId: string }) {
  const edTransitionsEnabled = useEdTransitionsEnabled();
  const [patient, setPatient] = useState<Patient | null>(null);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [callSummaries, setCallSummaries] = useState<PatientCallSummaryEntry[]>([]);
  const [interactions, setInteractions] = useState<AIInteraction[]>([]);
  const [summaries, setSummaries] = useState<PatientMemoryTopicSummary[]>([]);
  const [medications, setMedications] = useState<Medication[]>([]);
  const [transcripts, setTranscripts] = useState<Transcript[]>([]);
  const [callHistory, setCallHistory] = useState<CallHistoryEntry[]>([]);
  const [openTranscript, setOpenTranscript] = useState<Transcript | null>(null);
  // What Heather had in mind, beside the transcript (FEATURE_CALL_THINKING; null when off or not recorded).
  const callThinking = useCallThinking(openTranscript?.id);
  const thinkingCounts = useThinkingCounts(callThinking);
  const [showThinking, setShowThinking] = useState(true);
  const [thinkingPromptIndex, setThinkingPromptIndex] = useState<number | null>(null);
  useEffect(() => {
    setThinkingPromptIndex(null);
  }, [openTranscript?.id]);
  const [loading, setLoading] = useState(true);

  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An admin stopped all outreach for this patient (OutreachStopControl):
  // calling and texting from here is off until outreach is allowed again.
  const [outreachStopped, setOutreachStopped] = useState(false);
  // Phone off for this site (TELEPHONY=off, WCM Phase I): no calling or texting from here.
  const telephony = useTelephony();
  const [endingCall, setEndingCall] = useState(false);
  // Which card opened the edit window (null = closed); it shows only that card's fields.
  const [editView, setEditView] = useState<EditPatientView | null>(null);
  const editing = editView !== null;
  const [editingMed, setEditingMed] = useState<Medication | null>(null);
  const [addingMed, setAddingMed] = useState(false);
  const [showAllSummary, setShowAllSummary] = useState(false);
  const [showAllDemographics, setShowAllDemographics] = useState(false);
  const [showAllMeds, setShowAllMeds] = useState(false);
  const [profileTab, setProfileTab] = useState<'transcripts' | 'summary' | 'activity'>('transcripts');
  // Journal bookmark tabs down the left edge: A Overview / B Activity / C Tools.
  const [journalTab, setJournalTab] = useState<JournalTabId>('A');
  const heatherEscalationMode: ProductionCallEscalationMode = 'assistant_tools';
  const noiseReduction: ProductionCallNoiseReduction = 'far_field';

  const searchParams = new URLSearchParams(window.location.search);
  const action = searchParams.get('action');
  const justEnrolled = searchParams.get('enrolled') === '1';
  const enrollCheckinAt = searchParams.get('checkin') || '';
  const [enrollBannerOpen, setEnrollBannerOpen] = useState(justEnrolled);
  // Named from the patient's actual assignment rather than assumed. The banner
  // used to state "the ED 3-day check-in" outright, which stopped being true
  // once enrolment could assign any preset.
  const [enrolledProtocolName, setEnrolledProtocolName] = useState<string | null>(null);
  // 'checking' until the lookup returns, so the banner never claims a protocol
  // it has not confirmed, nor warns before it has looked.
  const [enrolledProtocolState, setEnrolledProtocolState] =
    useState<'checking' | 'assigned' | 'none'>('checking');
  // ED pilot: the teach-back arm gets a "start it now" action on the banner, so
  // the RA can run the in-ED session before the patient leaves the department.
  const [enrolledPresetKey, setEnrolledPresetKey] = useState<string | null>(null);
  // Nov 6, 2026: the in-ED call is held until the RA presses Start; while it
  // waits the Start card shows, even after a reload or a later visit.
  const [inEdCallWaiting, setInEdCallWaiting] = useState(false);
  const [teachBackState, setTeachBackState] =
    useState<'idle' | 'starting' | 'started' | 'failed'>('idle');
  const [teachBackError, setTeachBackError] = useState<string | null>(null);
  // The in-ED session already ran; the button turns into "Run teach-back again".
  const [teachBackAlreadyRan, setTeachBackAlreadyRan] = useState(false);

  useEffect(() => {
    if (!justEnrolled) return;
    let active = true;
    getPatientProtocols(patientId, 'active')
      .then((protocols) => {
        if (!active) return;
        // 'adhoc' is the implicit protocol behind one-off calls, not an enrolment.
        const enrolled = protocols.find((p) => p.template?.presetKey !== 'adhoc');
        setEnrolledProtocolName(enrolled?.template?.name ?? null);
        setEnrolledPresetKey(enrolled?.template?.presetKey ?? null);
        const waiting = protocols.some((protocol) =>
          (protocol.touchpoints ?? []).some(
            (touchpoint) => touchpoint.status === 'pending' && touchpoint.blockedReason === 'awaiting_ra_start'
          )
        );
        setInEdCallWaiting(waiting);
        if (waiting) setEnrollBannerOpen(true);
        setEnrolledProtocolState(enrolled ? 'assigned' : 'none');
      })
      .catch(() => {
        if (!active) return;
        setEnrolledProtocolName(null);
        setEnrolledPresetKey(null);
        setEnrolledProtocolState('none');
      });
    return () => {
      active = false;
    };
  }, [justEnrolled, patientId]);

  // A confirmed enrolment self-dismisses — it reports an action just taken.
  // A patient with NO protocol stays on screen: nothing is scheduled for them,
  // no call or text will ever fire, and that must not scroll away unnoticed.
  // The ED teach-back arm is excluded from the auto-dismiss: its banner carries
  // the "Start teach-back" action the RA came here to press, and the patient is
  // sitting in the department waiting. It stays until dismissed.
  // Both teach-back arms get the "start it now" action. For the teach-back-only
  // arm it matters more, not less: that Day-0 session is the entire protocol, so
  // if the RA never launches it the patient gets nothing at all.
  const isEdTransitionsArm =
    edTransitionsEnabled && enrolledPresetKey === ED_TRANSITIONS_7DAY_PRESET;
  // Every ED protocol preset key starts with "ed_".
  const isEdPatient = enrolledPresetKey?.startsWith('ed_') === true;
  const isEdRaStartArm =
    enrolledPresetKey === ED_TEACHBACK_7DAY_PRESET ||
    enrolledPresetKey === ED_TEACHBACK_ONLY_PRESET ||
    isEdTransitionsArm;
  useEffect(() => {
    if (!enrollBannerOpen || enrolledProtocolState !== 'assigned' || isEdRaStartArm) return;
    const timer = window.setTimeout(() => setEnrollBannerOpen(false), 5000);
    return () => window.clearTimeout(timer);
  }, [enrollBannerOpen, enrolledProtocolState, isEdRaStartArm]);

  // Starts the in-ED session and nothing else. It never attaches a
  // protocol: the arm the RA picked at enrollment is the protocol, so a
  // "Teach-Back only (no follow-up)" patient stays on exactly one protocol.
  const handleStartTeachBack = useCallback(async () => {
    setTeachBackState('starting');
    setTeachBackError(null);
    const outcome = await startInEdTeachBack(patientId);
    if (outcome.status === 'started') {
      setTeachBackState('started');
      return;
    }
    setTeachBackState('failed');
    if (outcome.alreadyRan) setTeachBackAlreadyRan(true);
    setTeachBackError(outcome.error);
  }, [patientId]);

  // Runs a copy of the in-ED session that already ran. Like the first run, it
  // attaches no protocol.
  const handleRerunTeachBack = useCallback(async () => {
    if (
      !window.confirm(
        'The teach-back session already ran for this patient. Run it again? This places a new call now and counts toward the daily call limit.'
      )
    ) {
      return;
    }
    setTeachBackState('starting');
    setTeachBackError(null);
    try {
      const result = await startEdTeachBackSession(patientId, { rerun: true });
      if (result?.success) {
        setTeachBackState('started');
      } else {
        setTeachBackState('failed');
        setTeachBackError(result?.message || 'Could not start the session.');
      }
    } catch (err) {
      setTeachBackState('failed');
      setTeachBackError(err instanceof Error ? err.message : 'Could not start the session.');
    }
  }, [patientId]);

  const handleStartEdIntro = useCallback(async () => {
    setTeachBackState('starting');
    setTeachBackError(null);
    try {
      const result = await startEdIntroSession(patientId);
      if (result?.success) {
        setTeachBackState('started');
      } else {
        setTeachBackState('failed');
        setTeachBackError(result?.message || 'Could not start the session.');
      }
    } catch (err) {
      setTeachBackState('failed');
      setTeachBackError(err instanceof Error ? err.message : 'Could not start the session.');
    }
  }, [patientId]);

  const handleStartEdSession = () =>
    void (isEdTransitionsArm
      ? handleStartEdIntro()
      : teachBackAlreadyRan
        ? handleRerunTeachBack()
        : handleStartTeachBack());
  const edSessionLabel = isEdTransitionsArm
    ? 'Start intro'
    : teachBackAlreadyRan
      ? 'Run teach-back again'
      : 'Start teach-back';
  // The teach-back card's words follow the arm (paper facts PLAN 3.12.4).
  const teachBackCopy = teachBackCardCopy({
    arm: teachBackCardArm(enrolledPresetKey, isEdTransitionsArm),
    phone: patient?.phone,
    started: teachBackState === 'started',
  });

  const loadProfile = useCallback(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      api.getPatient(patientId),
      api.getPatientMemoryTopicSummaries(patientId).catch(() => []),
      fetchMedications(patientId).then((r) => r.medications).catch(() => [] as Medication[]),
      api.getCallHistory(patientId).then((result) => result.calls || []).catch(() => []),
      api.getPatientCallSummaries(patientId).catch(() => [] as PatientCallSummaryEntry[]),
    ])
      .then(([details, sums, meds, calls, callSums]) => {
        if (!active) return;
        setPatient(details.patient);
        setEscalations(details.escalations || []);
        setInteractions(details.aiInteractions || []);
        setTranscripts(details.transcripts || []);
        setSummaries(sums);
        setMedications(meds);
        setCallHistory(calls);
        setCallSummaries(callSums);
      })
      .catch((err) => console.error('Profile load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [patientId]);

  useEffect(() => {
    const cleanup = loadProfile();
    return cleanup;
  }, [loadProfile]);

  // Re-pull Heather's per-call summaries so the Patient summary card fills in
  // without a page reload (after a call ends, or when a call escalates).
  const refreshCallSummaries = useCallback(() => {
    api
      .getPatientCallSummaries(patientId)
      .then((sums) => setCallSummaries(sums))
      .catch(() => {});
  }, [patientId]);

  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // polling fallback inside dashboardWS
    });

    const refreshEscalations = () => {
      api
        .getPatient(patientId)
        .then((details) => setEscalations(details.escalations || []))
        .catch((err) => console.error('Failed to refresh patient escalations', err));
    };

    const unsubscribeEscalation = dashboardWS.on(
      'escalation:created',
      (escalation: { patientId?: string }) => {
        if (escalation.patientId === patientId) {
          refreshEscalations();
          refreshCallSummaries();
        }
      },
    );

    const unsubscribeConnected = dashboardWS.on('connected', refreshEscalations);

    return () => {
      unsubscribeEscalation();
      unsubscribeConnected();
    };
  }, [patientId, refreshCallSummaries]);

  useEffect(() => {
    if (action === 'message') setComposerOpen(true);
  }, [action]);

  useEffect(() => {
    if (openTranscript || composerOpen || editing) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [openTranscript, composerOpen, editing]);

  // After an admin restarts the journey: re-pull the profile (alerts) and
  // remount the stage timeline so it reads the new protocol.
  const [journeyRestartKey, setJourneyRestartKey] = useState(0);
  const handleJourneyRestarted = useCallback(() => {
    loadProfile();
    refreshCallSummaries();
    setJourneyRestartKey((k) => k + 1);
  }, [loadProfile, refreshCallSummaries]);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3200);
  };

  const openEdit = useCallback(
    async (view: EditPatientView) => {
      if (!patient) return;
      setEditView(view);
    },
    [patient]
  );

  /**
   * The call this patient currently has open, if any. Derived from call history
   * rather than held as separate state so it stays true after any refresh.
   * queued/ringing/in-progress are the non-terminal provider statuses; a row
   * with a completedAt is finished whatever its status says.
   */
  const activeCall = useMemo(() => findActiveCall(callHistory), [callHistory]);

  // While a call is open, refresh so the button disappears on its own when the
  // call ends normally — without this the clinician sees a stale "in progress"
  // until they navigate away. Polling stops as soon as nothing is active.
  useEffect(() => {
    if (!activeCall) return;
    const timer = window.setInterval(() => {
      api
        .getCallHistory(patientId)
        .then((result) => setCallHistory(result.calls || []))
        .catch(() => {});
      refreshCallSummaries();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeCall, patientId, refreshCallSummaries]);

  // A call's summary is written a few seconds after it ends, so when a call
  // finishes (activeCall goes truthy → falsy) re-pull summaries a few times to
  // fill the card in without a reload.
  const wasCallActiveRef = useRef(false);
  useEffect(() => {
    const wasActive = wasCallActiveRef.current;
    const isActive = Boolean(activeCall);
    wasCallActiveRef.current = isActive;
    if (!wasActive || isActive) return;
    const timers = [3000, 8000, 15000].map((ms) => window.setTimeout(refreshCallSummaries, ms));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [activeCall, refreshCallSummaries]);

  const handleEndCall = useCallback(async () => {
    if (!activeCall?.sessionId || endingCall) return;
    setEndingCall(true);
    try {
      const result = await api.endVoiceSession(activeCall.sessionId);
      flash(result.endedNow ? 'Call ended.' : 'That call had already finished.');
      const refreshed = await api.getCallHistory(patientId).catch(() => ({ calls: [] }));
      setCallHistory(refreshed.calls || []);
    } catch {
      flash('Could not end the call. Try again.');
    } finally {
      setEndingCall(false);
    }
  }, [activeCall, endingCall, patientId]);

  const handleCall = useCallback(async () => {
    if (!patient || busy) return;
    setBusy(true);
    try {
      if (shouldThrottleCall(patient.id)) {
        flash('A call was recently placed for this patient.');
        setBusy(false);
        return;
      }

      await initiateCall(patient.id, 'Care Team', undefined, undefined, {
        heatherEscalationMode,
        noiseReduction,
      });
      flash(`Heather is calling ${patientName(patient)}…`);
    } catch {
      clearCallThrottle(patient.id);
      flash('Could not place the call. Try again.');
    } finally {
      setBusy(false);
    }
  }, [patient, busy, heatherEscalationMode, noiseReduction]);

  const handleSend = useCallback(async () => {
    if (!patient || !draft.trim() || busy) return;
    setBusy(true);
    try {
      await sendMessageToPatient(patient.id, draft.trim(), 'Care Team');
      flash('Message sent.');
      setDraft('');
      setComposerOpen(false);
    } catch {
      flash('Could not send the message.');
    } finally {
      setBusy(false);
    }
  }, [patient, draft, busy]);

  const risk = useMemo(
    () => (patient ? assessRisk(patient, escalations) : null),
    [patient, escalations],
  );

  if (loading) {
    return (
      <div className="cc-root cc-root--no-waves">
        <PageShell className="!pt-8">
          <Spinner />
        </PageShell>
      </div>
    );
  }

  if (!patient || !risk) {
    return (
      <div className="cc-root cc-root--no-waves">
        <PageShell className="!pt-8">
          <div className="cc-empty">
            <strong>Patient not found</strong>
            <button onClick={() => navigate('/clinician-dashboard')} className="underline" style={{ color: 'var(--cc-sky-deep)' }}>
              Back to Clinician Dashboard
            </button>
          </div>
        </PageShell>
      </div>
    );
  }

  const c = tierColor(risk.tier);
  const profile = patient.patientProfile;
  const demographics = deriveDemographics(patient);
  // Secondary demographics — hidden behind "Show more" so the panel stays tight.
  // Only fields we actually have a value for are listed.
  const secondaryDemos = (
    [
      // Discharge provenance, parsed at enrolment and previously unused.
      demographics.hospital && { label: 'Discharged from', value: demographics.hospital },
      demographics.attending && { label: 'Attending', value: demographics.attending },
      demographics.careTeam && { label: 'Care team', value: demographics.careTeam },
      demographics.nextFollowUp && { label: 'Next follow-up', value: demographics.nextFollowUp },
      // Nov 6, 2026: insurance is not part of the ED program, so ED patients do not show it.
      !isEdPatient && demographics.insuranceProvider && { label: 'Insurance', value: demographics.insuranceProvider },
      !isEdPatient && demographics.insuranceStatus && { label: 'Coverage', value: demographics.insuranceStatus },
      demographics.race && { label: 'Race / ethnicity', value: demographics.race },
      demographics.email && { label: 'Email', value: demographics.email },
      demographics.referringPhysician && { label: 'Referring MD', value: demographics.referringPhysician },
      demographics.lastVisit && { label: 'Last visit', value: demographics.lastVisit },
      demographics.address && { label: 'Address', value: demographics.address },
    ] as Array<{ label: string; value: string } | false | undefined | null>
  ).filter(Boolean) as Array<{ label: string; value: string }>;
  const medSummary = buildMedicalSummary(patient, interactions);
  const openEsc = escalations.filter((e) => e.status === 'unreviewed');
  const emergencyEsc = openEsc.filter((e) => e.level === 'emergency');
  // 'moderate' sits with urgent: the panel has two severity columns, and a
  // moderate alert is emphatically not an emergency. Nothing is dropped.
  const urgentEsc = openEsc.filter((e) => e.level !== 'emergency');
  const callNumbers = buildCallNumbers(transcripts);
  const topSummaries = [...summaries].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const sortedTranscripts = [...transcripts].sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
  );
  const transcriptIds = new Set(sortedTranscripts.map((transcript) => transcript.id));
  const callByTranscriptId = new Map(
    callHistory
      .filter((call): call is CallHistoryEntry & { transcriptId: string } => !!call.transcriptId)
      .map((call) => [call.transcriptId, call])
  );
  const callsWithoutTranscripts = callHistory.filter(
    (call) => !call.transcriptId || !transcriptIds.has(call.transcriptId)
  );
  const conversationCount = sortedTranscripts.length + callsWithoutTranscripts.length;

  return (
    // --cc-paper-2 is re-pointed to the neutral 100 for this page's subtree: the
    // stock beige read as off-palette against the white → Sky → Peach wash. Every
    // chip / hover / tab-track fill on the profile (and its child cards) picks
    // this up, so neutral fills are one consistent grey and tinted fills are Sky.
    <div className="cc-root cc-root--no-waves" style={PROFILE_TOKENS}>
      {/* Shared page frame, so the profile starts on the nav's left edge like
          every other page. No wave band here, so the top padding is trimmed. */}
      <PageShell className="relative !pt-8">
        <button
          onClick={() => navigate('/clinician-dashboard')}
          className="mb-5 inline-flex items-center gap-2 text-sm font-semibold transition-colors hover:text-[var(--cc-sky-deep)]"
          style={{ color: 'var(--cc-ink-soft)' }}
        >
          <ArrowLeft size={16} /> Clinician Dashboard
        </button>

        {/* Enrolled confirmation — same cc-card language as the profile, not a
            traffic-light strip. The ED teach-back arm is the page's key action. */}
        {enrollBannerOpen && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
            className="cc-card mb-5 overflow-hidden"
          >
            {enrolledProtocolState === 'checking' ? (
              <div className="px-5 py-4 sm:px-6">
                <p className="cc-eyebrow" style={{ color: 'var(--cc-sky-deep)' }}>
                  Enrollment
                </p>
                <p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                  Confirming the assigned protocol…
                </p>
              </div>
            ) : isEdRaStartArm ? (
              <>
                {/* Phones: the text runs full width and the call button sits full width
                    under it; the dismiss lives in the corner so it never squeezes either.
                    From sm up the button sits beside the text, clear of the dismiss.
                    The profile renders at zoom 0.8, so below sm the dismiss and the call
                    button are 56 CSS px (44.8 px on screen). */}
                <div
                  className="relative px-5 py-5 sm:px-6"
                  style={{
                    background:
                      'linear-gradient(135deg, rgba(167,207,242,0.38) 0%, rgba(253,182,170,0.20) 62%, transparent 100%)',
                  }}
                >
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 flex-1 basis-72 pr-14 sm:pr-10">
                      <p className="cc-eyebrow" style={{ color: 'var(--cc-sky-deep)' }}>
                        {isEdTransitionsArm ? 'ED transitions' : 'ED teach-back'}
                      </p>
                      <h2
                        className="cc-display mt-1"
                        style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.2 }}
                      >
                        {teachBackCopy.title}
                      </h2>
                      <p className="mt-1.5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                        {teachBackCopy.body}
                      </p>
                      {teachBackState === 'started' && (
                        <p className="mt-2 text-sm font-semibold" style={{ color: 'var(--cc-green)' }}>
                          {teachBackCopy.startedLine}
                        </p>
                      )}
                      {teachBackError && (
                        <p className="mt-2 text-sm" style={{ color: 'var(--cc-red)' }}>
                          {teachBackError}
                        </p>
                      )}
                      {telephony.off && (
                        <p className="mt-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                          {telephony.reason}
                        </p>
                      )}
                    </div>
                    {teachBackState !== 'started' && (
                      // Below sm a one-row grid with a 56px floor stretches the button to it
                      // (ActionButton takes no class); from sm up the flex column it always was.
                      <div className="grid min-h-[56px] w-full gap-1.5 sm:mr-10 sm:flex sm:min-h-0 sm:w-auto sm:min-w-[220px] sm:flex-col">
                        <ActionButton
                          variant="primary"
                          onClick={handleStartEdSession}
                          disabled={teachBackState === 'starting' || telephony.off}
                          full
                        >
                          <Phone size={15} />
                          {teachBackState === 'starting' ? 'Starting…' : edSessionLabel}
                        </ActionButton>
                      </div>
                    )}
                  </div>
                  {/* After the content in DOM order, so a screen reader or keyboard reaches
                      the title and the call button first; drawn in the corner. */}
                  <button
                    type="button"
                    onClick={() => setEnrollBannerOpen(false)}
                    className="absolute right-2 top-2 flex h-14 w-14 items-center justify-center rounded-full transition-colors hover:bg-black/[.05] sm:h-11 sm:w-11"
                    aria-label="Dismiss"
                  >
                    <X size={16} style={{ color: 'var(--cc-ink-soft)' }} />
                  </button>
                </div>
                <div
                  className="border-t px-5 py-4 sm:px-6"
                  style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-elevated)' }}
                >
                  <p className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                    {teachBackCopy.listHeading}
                  </p>
                  <ul className="mt-1.5 space-y-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                    {teachBackCopy.listItems.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              </>
            ) : (
              <div className="flex items-start gap-3 px-5 py-4 sm:px-6">
                <span className="mt-0.5 shrink-0">
                  {enrolledProtocolState === 'none' ? (
                    <AlertTriangle size={18} style={{ color: 'var(--cc-amber)' }} />
                  ) : (
                    <CheckCircle2 size={18} style={{ color: 'var(--cc-green)' }} />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p
                    className="text-sm font-semibold"
                    style={{
                      color: enrolledProtocolState === 'none' ? 'var(--cc-amber)' : 'var(--cc-ink)',
                    }}
                  >
                    {enrolledProtocolState === 'none'
                      ? 'Enrolled, but no protocol was assigned'
                      : 'Enrolled, first check-in scheduled'}
                  </p>
                  <p className="mt-0.5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                    {enrolledProtocolState === 'none' ? (
                      <>
                        {`Nothing is scheduled for ${patientName(patient)}. No calls or texts will go out. `}
                        Assign a protocol from the schedule below.
                      </>
                    ) : (
                      <>
                        {enrolledProtocolName
                          ? `${patientName(patient)} is on ${enrolledProtocolName}.`
                          : `${patientName(patient)} is enrolled.`}
                        {enrollCheckinAt &&
                          ` First outreach: ${new Date(enrollCheckinAt).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`}
                      </>
                    )}
                  </p>
                </div>
                <button
                  onClick={() => setEnrollBannerOpen(false)}
                  className="shrink-0 rounded-full p-1 transition-colors hover:bg-black/[.05]"
                  aria-label="Dismiss"
                >
                  <X size={16} style={{ color: 'var(--cc-ink-faint)' }} />
                </button>
              </div>
            )}
          </motion.div>
        )}

        {/* ════ JOURNAL — three bookmark tabs (A/B/C) down the left edge, one
            page shown at a time, like the index tabs of an old ledger.
              A · Overview — the patient card: schedule, medications, demographics.
              B · Activity — open alerts, summaries, the transcript drawer.
              C · Tools — simulated time and the dev testing panels.
            The cards inside each page are unchanged; only the outer layout
            switched from a 60/40 two-column grid to this paged ledger. ════ */}
        <div className="relative flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-6 min-[1900px]:block">
          {/* A/B/C selector. On a wide screen (≥1640px) the page's centred frame
              leaves a real left gutter, so the circles float there — centred in
              that gutter — pinned in view. On a laptop there is no gutter, so
              they sit as an in-flow column just left of the pages; on a phone,
              a row above them. */}
          <div className="lg:shrink-0 min-[1900px]:fixed min-[1900px]:left-[calc((100vw_-_1500px)/4)] min-[1900px]:top-1/2 min-[1900px]:z-30 min-[1900px]:-translate-x-1/2 min-[1900px]:-translate-y-1/2">
            <div className="lg:sticky lg:top-24 min-[1900px]:static">
              <JournalTabs active={journalTab} onChange={setJournalTab} />
            </div>
          </div>

          <div className="min-w-0 lg:flex-1">
            {/* ═══ PAGE A — Overview (clinical snapshot) ═══ */}
            <section
              id="journal-page-A"
              role="tabpanel"
              aria-label="Main"
              hidden={journalTab !== 'A'}
            >
          <div className="flex flex-col gap-4">
          {/* Simulated time bar — dev-only, moved here from Tools. Fast-forwards
              the patient's clock to test scheduled calls. Null in WCM builds. */}
          {SimulatedTimeBar ? <SimulatedTimeBar patientId={patientId} /> : null}
          {/* ════ patient name card ════ */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            className="cc-card overflow-hidden"
          >
          {/* Header band — less bottom padding than top, since "Why ranked" now
              ends the band and its pills already carry their own visual padding. */}
          <div className="px-5 pb-4 pt-5 sm:px-6 sm:pb-4 sm:pt-6" style={{ background: `linear-gradient(135deg, ${c.bg}, transparent 62%)` }}>
            <div className="flex flex-wrap items-start justify-between gap-4">
              {/* basis-80 + flex-1: the identity column shrinks and lets its chips
                  wrap internally, so the action stack stays on the first row
                  instead of being pushed underneath by a long "Why ranked" run. */}
              <div className="flex min-w-0 flex-1 basis-80 items-start gap-4">
                <Avatar text={initials(patient)} tier={risk.tier} size={56} />
                <div className="min-w-0 flex-1">
                  <h1 className="cc-display break-words" style={{ fontSize: 26, fontWeight: 700, lineHeight: 1.15 }}>
                    {patientName(patient)}
                  </h1>
                  <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                    <RiskPill tier={risk.tier} score={risk.score} />
                    {profile?.age != null && (
                      <span className="cc-mono text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                        {profile.age}y{profile.gender ? ` · ${profile.gender}` : ''}
                      </span>
                    )}
                    {patient.diseasePhase && patient.diseasePhase !== 'unknown' && (
                      <span className="rounded-full px-2.5 py-0.5 text-[13px] font-medium capitalize" style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}>
                        {patient.diseasePhase.replace(/-/g, ' ')}
                      </span>
                    )}
                    <span className="cc-mono text-sm" style={{ color: 'var(--cc-ink-soft)' }}>{patient.phone}</span>
                    {/* ED pilot program (F12): the patient asked for no texts; calls continue. */}
                    {patientAsksNoTexts(patient.caseContext) && (
                      <span className="rounded-full px-2.5 py-0.5 text-[13px] font-semibold" style={{ background: '#F8EADB', color: '#B57A43' }}>
                        {NO_TEXTS_BADGE}
                      </span>
                    )}
                  </div>
                  {/* Inside the name column, immediately under the tags. It used
                      to sit below the whole header row, so it had to clear the
                      action buttons beside it — that cleared height, not this
                      margin, was the gap. */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
                    <span className="cc-eyebrow mr-1">Why ranked</span>
                    {risk.drivers.map((d) => (
                      <span key={d} className="rounded-full border px-2.5 py-0.5 text-[13px] font-medium" style={{ background: 'rgba(255,255,255,0.7)', borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink-soft)' }}>
                        {d}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {/* Two rows: the primary call action on its own line, with the
                  two secondary actions splitting the width beneath it. The
                  column sizes to the call button, and `full` on each child
                  makes the pair below line up with its edges — ActionButton
                  takes no className, so the halves come from flex-1 wrappers. */}
              <div className="flex shrink-0 flex-col gap-2">
                {/* While a call is open the primary action becomes ending it —
                    placing a second call on top of a live one is never what the
                    clinician means, and until now there was no way to stop one. */}
                {activeCall ? (
                  <div className="rounded-xl border p-3" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}>
                    <div className="mb-2 flex items-center gap-2 text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                      <LoaderCircle size={15} className="animate-spin" style={{ color: 'var(--cc-sky-deep)' }} />
                      Call in progress
                    </div>
                    <p className="mb-2.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                      Started {new Date(activeCall.createdAt).toLocaleTimeString()}.
                    </p>
                    <ActionButton variant="danger" onClick={() => void handleEndCall()} disabled={endingCall} full>
                      <PhoneOff size={15} /> {endingCall ? 'Ending…' : 'End call'}
                    </ActionButton>
                  </div>
                ) : isEdRaStartArm && (enrollBannerOpen || inEdCallWaiting) && teachBackState !== 'started' ? (
                  <ActionButton
                    variant="primary"
                    onClick={handleStartEdSession}
                    disabled={teachBackState === 'starting' || outreachStopped || telephony.off}
                    full
                  >
                    <Phone size={15} />
                    {teachBackState === 'starting' ? 'Starting…' : edSessionLabel}
                  </ActionButton>
                ) : (
                  <ActionButton variant="primary" onClick={handleCall} disabled={busy || outreachStopped || telephony.off} full>
                    <Phone size={15} /> Call with Heather
                  </ActionButton>
                )}
                <div className="flex gap-2">
                  <div className="flex-1">
                    <ActionButton variant="ghost" onClick={() => setComposerOpen(true)} disabled={outreachStopped || telephony.off} full>
                      <MessageSquare size={15} /> Message
                    </ActionButton>
                  </div>
                  <div className="flex-1">
                    <ActionButton variant="ghost" onClick={() => void openEdit('all')} full>
                      <Pencil size={14} /> Edit
                    </ActionButton>
                  </div>
                </div>
                {telephony.off && (
                  <p className="text-[12.5px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    {telephony.reason}
                  </p>
                )}
                {/* Admin only (the component renders nothing for anyone else). */}
                <RestartJourneyButton
                  patientId={patientId}
                  firstName={patient.firstName}
                  onRestarted={handleJourneyRestarted}
                  portalStyle={PROFILE_TOKENS}
                />
                {/* Admin and developer roles: the instructions Heather would start the next call with. */}
                <NextCallPromptButton patientId={patientId} portalStyle={PROFILE_TOKENS} />
                {/* Admins: the button. Everyone: the status while outreach is stopped. */}
                <OutreachStopControl
                  patientId={patientId}
                  firstName={patient.firstName}
                  onStatusChange={setOutreachStopped}
                  onChanged={(message) => {
                    flash(message);
                    handleJourneyRestarted();
                  }}
                  portalStyle={PROFILE_TOKENS}
                />
              </div>
            </div>

          </div>

          {/* Open alerts — shown right under the patient name when there are
              unresolved escalations. The call schedule has been removed; the
              Care stage timeline below covers where the patient is. */}
          {openEsc.length > 0 && (
            <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <Panel
                icon={<Bell size={16} style={{ color: 'var(--cc-red)' }} />}
                title="Alerts"
                sub={`${openEsc.length}`}
                collapsibleId="overview-alerts"
              >
                <div className="grid grid-cols-1 gap-4">
                  {emergencyEsc.length > 0 && (
                    <AlertColumn
                      heading="Emergency"
                      alerts={emergencyEsc}
                      tone="red"
                      callNumbers={callNumbers}
                      onReview={(id) => navigate(`/clinician-dashboard/alert/${id}`)}
                      paired={false}
                      side="left"
                    />
                  )}
                  {urgentEsc.length > 0 && (
                    <AlertColumn
                      heading="Urgent"
                      alerts={urgentEsc}
                      tone="amber"
                      callNumbers={callNumbers}
                      onReview={(id) => navigate(`/clinician-dashboard/alert/${id}`)}
                      paired={false}
                      side="right"
                    />
                  )}
                </div>
              </Panel>
            </div>
          )}
          </motion.div>{/* end patient name card */}

          {/* Live call supervision (FEATURE_LIVE_CALL_SUPERVISION): a supervised
              third-party call's live transcript, status, End Call, care-manager
              question and handoff. Self-hiding (flag off: the routes 404). */}
          <LiveCallSupervisionCard patientId={patientId} />

          {/* Care stage timeline (the calendar) — below the patient name card,
              its own card. Self-hiding when there is no schedule. */}
          <StageTimeline key={journeyRestartKey} patientId={patientId} escalations={escalations} />

          {/* ════ details card — summary, medications, navigation ════ */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            className="cc-card overflow-hidden"
          >
          {/* Patient summary and medications, side by side. */}
          <div className="grid grid-cols-1 sm:grid-cols-2" style={{ borderColor: 'var(--cc-line)' }}>
            {/* Patient summary — Heather's per-call care notes */}
            <div className="p-5 sm:border-r sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <PatientSummaryCard patientId={patientId} summaries={callSummaries} />
            </div>
            {/* Medications */}
            <div className="border-t p-5 sm:border-t-0 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <Panel
                icon={<Pill size={16} style={{ color: 'var(--cc-peach)' }} />}
                title="Medications"
                sub={`${medications.length}`}
                collapsibleId="medications"
                action={
                  <button
                    type="button"
                    onClick={() => setAddingMed(true)}
                    className="inline-flex items-center gap-1 text-[13px] font-semibold hover:underline"
                    style={{ color: 'var(--cc-sky-deep)' }}
                  >
                    <Plus size={14} /> Add medication
                  </button>
                }
              >
                {medications.length ? (
                  <div className="flex flex-col gap-5">
                    {/* Purpose groups flow across two columns — 1 | 2, then
                        3 | 4 beneath — now that the panel has the full card
                        width. items-start so a short group does not stretch to
                        match a tall one beside it. */}
                    <div className="grid grid-cols-1 items-start gap-x-8 gap-y-6 sm:grid-cols-2">
                    {groupMedicationsByPurpose(
                      showAllMeds ? medications : medications.slice(0, MED_PREVIEW_COUNT)
                    ).map((group) => (
                      <div key={group.purpose}>
                        {/* Type scale down the panel (authored px; the shell renders
                            at zoom 0.8): title 18/600 -> group 14/700 caps -> drug
                            17/600 -> other name / dose 15 -> directions 15 ->
                            last taken 14. The group sits below the panel title so
                            it cannot compete with it, and the caps carry the
                            distinction (most drug names in the data are lowercase). */}
                        <h4
                          className="text-sm font-bold uppercase leading-tight tracking-wide"
                          style={{ color: 'var(--cc-ink)' }}
                        >
                          {group.label}
                        </h4>
                        <p
                          className="mb-3 mt-1 text-sm leading-snug"
                          style={{ color: 'var(--cc-ink-soft)' }}
                        >
                          {group.hint}
                        </p>
                        <div className="flex flex-col">
                          {group.medications.map((m) => {
                            const nameParts = medicationNameParts(m.medicationName);
                            // A schedule on file wins; otherwise the directions
                            // that were typed into the name field, in full (they
                            // are the only place a course length like "for 5
                            // days" is recorded).
                            const schedule = formatSchedule(m.frequency) ?? nameParts.directions;
                            const window = scheduleTimeOfDay(m.frequency ?? nameParts.directions);
                            const lastTaken = formatLastTaken(m.lastTakenAt);
                            return (
                              <div
                                key={m.id}
                                className="flex items-start justify-between gap-3 border-b py-3.5 first:pt-0 last:border-0 last:pb-0"
                                style={{ borderColor: 'var(--cc-line)' }}
                              >
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                    <span className="break-words text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                                      {nameParts.name}
                                      {nameParts.otherName && (
                                        <span className="font-normal" style={{ color: 'var(--cc-ink-soft)' }}>
                                          {` (${nameParts.otherName})`}
                                        </span>
                                      )}
                                    </span>
                                    {m.dosage && (
                                      <span className="cc-mono text-[15px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                                        {m.dosage}
                                      </span>
                                    )}
                                  </div>
                                  <div
                                    className="mt-1 text-[15px] leading-normal"
                                    style={{ color: schedule ? 'var(--cc-ink)' : 'var(--cc-ink-soft)' }}
                                  >
                                    {schedule ?? 'Schedule not recorded'}
                                    {window ? ` (${window})` : ''}
                                  </div>
                                  <div
                                    className="mt-1.5 flex items-center gap-1.5 text-sm leading-snug"
                                    style={{ color: 'var(--cc-ink-soft)' }}
                                  >
                                    <Clock size={14} aria-hidden="true" className="shrink-0" />
                                    {lastTaken ? `Last taken ${lastTaken}` : 'Last taken: Not recorded'}
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  {typeof m.adherenceRate === 'number' && (
                                    <span
                                      className="cc-mono rounded-full px-2.5 py-0.5 text-[13px] font-semibold"
                                      style={
                                        m.adherenceRate >= 0.8
                                          ? { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }
                                          : { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' }
                                      }
                                      title="Adherence rate"
                                    >
                                      {Math.round(m.adherenceRate * 100)}%
                                    </span>
                                  )}
                                  <button
                                    onClick={() => setEditingMed(m)}
                                    title="Edit medication"
                                    aria-label={`Edit ${nameParts.name}`}
                                    className="rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)]"
                                  >
                                    <Pencil size={15} style={{ color: 'var(--cc-ink-soft)' }} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                    </div>
                    {medications.length > MED_PREVIEW_COUNT && (
                      <button
                        onClick={() => setShowAllMeds((prev) => !prev)}
                        className="self-start text-[13px] font-semibold hover:underline"
                        style={{ color: 'var(--cc-sky-deep)' }}
                      >
                        {showAllMeds
                          ? 'Show fewer'
                          : `Show all ${medications.length} medications`}
                      </button>
                    )}
                  </div>
                ) : (
                  <Empty text="No active medications on file." />
                )}
              </Panel>
            </div>
          </div>{/* Summary | Medications grid */}

          {/* Appointments — Row 4 of the Overview page (moved here from Activity,
              where Navigation outcomes used to sit). */}
          <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
            <AppointmentsCard patientId={patientId} />
          </div>
          </motion.div>

          {/* Discharge document — what happened in the ED, medicines, follow-up,
              return precautions, original text. Self-hiding (no document on file). */}
          <DischargeDocumentCard
            patientId={patientId}
            careTeamEdits={careTeamEditsOf(patient)}
            onEdit={() => void openEdit('discharge')}
          />
          <DischargePhotosSection patientId={patientId} />
          <PatientSummariesSection patientId={patientId} />
          </div>{/* Overview stack (timeline + patient card) */}
            </section>

            {/* ═══ PAGE B — Activity (Heather's work) ═══ */}
            <section
              id="journal-page-B"
              role="tabpanel"
              aria-label="Patient Activity"
              hidden={journalTab !== 'B'}
            >

          {/* ════ open alerts, patient summary, then the conversation
              log drawer. ════ */}
          {/* The rail flows at its natural height. It used to be a sticky box
              capped at 100vh with its own overflow — but the app shell's zoom
              container is a scroll ancestor, so `sticky` never engaged, and
              inside the 0.8 zoom the cap came out at ~80% of the viewport: the
              conversation log was simply cut off at the rail's bottom edge.
              Now only the log scrolls, inside a deliberately bounded card. */}
          <div className="flex min-w-0 flex-col gap-6">

          {/* G4 — Heather's live reasoning, pinned at the top of the rail while
              a call is in flight. Self-hiding: it renders nothing until the
              first `reasoning:event` for this patient arrives, so a profile
              with no live call is untouched. */}
          <LiveReasoningPane
            patientId={patientId}
            wrapper={(pane) => <div className="cc-card p-5 sm:p-6">{pane}</div>}
          />

          {/* Live task checklist (FEATURE_CALL_TASK_CHECKLIST): every action
              Heather takes on the call, green / yellow / red as it happens.
              Self-hiding: nothing renders with the flag off or no tracked call. */}
          <CallTaskChecklist patientId={patientId} />

          {/* Nurse line (FEATURE_NURSE_LIVE_CALLS): "Nurse takes the calls" switch.
              Self-hiding with the feature off or for non-staff. */}
          <NurseLineCard patientId={patientId} firstName={patient?.firstName ?? null} />

          {openEsc.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
              className="cc-card p-5 sm:p-6"
            >
              <Panel
                icon={<Bell size={16} style={{ color: 'var(--cc-red)' }} />}
                title="Open alerts"
                sub={`${openEsc.length}`}
                collapsibleId="alerts"
              >
                {/* Two columns split by severity, divided by the same hairline
                    used between page sections. A column with nothing in it is
                    dropped entirely and the other takes the full width — the
                    common case, since emergencies are rare. In this narrower
                    column the pair stacks instead of sitting side by side. */}
                <div className="grid grid-cols-1 gap-4">
                  {emergencyEsc.length > 0 && (
                    <AlertColumn
                      heading="Emergency"
                      alerts={emergencyEsc}
                      tone="red"
                      callNumbers={callNumbers}
                      onReview={(id) => navigate(`/clinician-dashboard/alert/${id}`)}
                      paired={false}
                      side="left"
                    />
                  )}
                  {urgentEsc.length > 0 && (
                    <AlertColumn
                      heading="Urgent"
                      alerts={urgentEsc}
                      tone="amber"
                      callNumbers={callNumbers}
                      onReview={(id) => navigate(`/clinician-dashboard/alert/${id}`)}
                      paired={false}
                      side="right"
                    />
                  )}
                </div>
              </Panel>
            </motion.div>
          )}

          {/* Patient details — demographics, appointments, episode and the
              resolution / comprehension / contacts / cadence cards, moved here
              from Overview so that page stays a focused snapshot. */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            className="cc-card overflow-hidden"
          >
            {/* Demographics */}
            <div className="p-5 sm:p-6">
              <Panel
                icon={<IdCard size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
                title="Demographics"
                collapsibleId="demographics"
                action={
                  <button
                    onClick={() => void openEdit('demographics')}
                    className="inline-flex items-center gap-1 text-[13px] font-semibold hover:underline"
                    style={{ color: 'var(--cc-sky-deep)' }}
                  >
                    <Pencil size={13} /> Edit
                  </button>
                }
              >
                {/* Two columns across the panel: the essentials field grid on
                    the left, the diagnosis and allergies blocks on the right.
                    Below `sm` they stack in that order. */}
                <div className="grid grid-cols-1 items-start gap-x-8 sm:grid-cols-2">
                <div className="grid grid-cols-2 gap-x-6 gap-y-4">
                  <Demo label="Age" value={demographics.age != null ? `${demographics.age}` : undefined} />
                  <Demo label="Date of birth" value={demographics.dob} />
                  <Demo label="Gender" value={demographics.gender} />
                  <Demo label="Phone" value={demographics.phone} />
                  <Demo label="Language" value={demographics.language} />
                  <Demo label="MRN" value={demographics.mrn} />
                  <Demo label="Disease phase" value={demographics.diseasePhase} />
                  <Demo
                    label="Discharged"
                    value={
                      demographics.dischargeDate
                        ? new Date(demographics.dischargeDate).toLocaleDateString('en-US', {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                          })
                        : undefined
                    }
                  />
                  {showAllDemographics &&
                    secondaryDemos.map((d) => <Demo key={d.label} label={d.label} value={d.value} />)}
                </div>
                <div>
                <div
                  className="mt-4 border-t pt-4 sm:mt-0 sm:border-t-0 sm:pt-0"
                  style={{ borderColor: 'var(--cc-line)' }}
                >
                  <div className="cc-eyebrow mb-1.5">Diagnosis</div>
                  <DiagnosisValue value={demographics.diagnosis} />
                </div>
                <div
                  className="mt-4 border-t pt-4"
                  style={{ borderColor: 'var(--cc-line)' }}
                >
                  <div className="cc-eyebrow mb-1.5">Allergies</div>
                  {demographics.allergies?.length ? (
                    <ul className="flex flex-col gap-1">
                      {demographics.allergies.map((allergy, index) => (
                        <li
                          key={`${allergy}-${index}`}
                          className="flex gap-2 break-words text-sm leading-snug"
                          style={{ color: 'var(--cc-ink)' }}
                        >
                          <span aria-hidden="true" style={{ color: 'var(--cc-red)' }}>
                            •
                          </span>
                          <span className="min-w-0">{allergy}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
                      Not recorded
                    </p>
                  )}
                </div>
                </div>
                </div>
                {secondaryDemos.length > 0 && (
                  <button
                    onClick={() => setShowAllDemographics((v) => !v)}
                    className="mt-4 text-[13px] font-semibold hover:underline"
                    style={{ color: 'var(--cc-sky-deep)' }}
                  >
                    {showAllDemographics
                      ? 'Show less'
                      : `Show ${secondaryDemos.length} more field${secondaryDemos.length === 1 ? '' : 's'}`}
                  </button>
                )}
              </Panel>
            </div>

            {/* Navigation outcomes — moved here from Overview (Appointments now
                takes its place there). */}
            <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <PatientNavigationCard patientId={patientId} />
            </div>

            {/* Episode — Day 0 to 7 for ED-transitions patients. Self-hiding. */}
            {isEdTransitionsArm && (
              <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
                <PatientEpisodeSection patientId={patientId} />
              </div>
            )}

            {/* Discharge plan — care loops (FEATURE_CARE_LOOPS). Self-hiding (flag off / no loops). */}
            <DischargePlanCard patientId={patientId} />

            {/* What Heather handled — resolution ledger. Self-hiding. */}
            <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <HeatherHandledStrip patientId={patientId} />
            </div>

            {/* SDOH codes — suggested Z-codes to review + copy. Self-hiding (flag off / none). */}
            <SdohPatientSection patientId={patientId} />

            {/* Comprehension — ED pilot teach-back results. Self-hiding. */}
            <ComprehensionCard
              patientId={patientId}
              wrapper={(card) => (
                <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
                  {card}
                </div>
              )}
            />

            {/* ED episode — advisory plan, teach-back scores, follow-ups. Self-hiding (200 only). */}
            <EdEpisodePanel
              patientId={patientId}
              wrapper={(panel) => (
                <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
                  {panel}
                </div>
              )}
            />

            {/* Caregivers & escalation contacts */}
            <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <EscalationContactsCard patientId={patientId} />
            </div>

            {/* Cadence recommendation. Self-hiding. */}
            <CadenceRecommendationCard
              patientId={patientId}
              flat
              wrapper={(card) => (
                <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
                  {card}
                </div>
              )}
            />
          </motion.div>
          </div>
            </section>

            {/* ═══ PAGE C — Tools (dev / testing) ═══ */}
            <section
              id="journal-page-C"
              role="tabpanel"
              aria-label="Logs"
              hidden={journalTab !== 'C'}
            >
              {/* Conversation log lives here now (moved from Activity); the dev
                  testing panels follow it below. */}
              <div className="flex flex-col gap-6">

          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            // Bounded on purpose: grows with its content from a 22rem floor up
            // to about one screen (the real viewport below the TopBar, divided
            // back out of the shell's 0.8 zoom — same maths as .cc-root--fill),
            // then the body scrolls under the fixed header.
            className="cc-card flex min-h-[22rem] flex-col overflow-hidden lg:max-h-[max(34rem,calc((100vh-64px)/0.8-3rem))]"
          >
            {/* Drawer header — icon, title, tabs (stays fixed while the body scrolls) */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-3 border-b px-5 py-4 sm:px-6" style={{ borderColor: 'var(--cc-line)' }}>
              {profileTab === 'summary' || profileTab === 'activity' ? (
                <Sparkles size={16} style={{ color: 'var(--cc-lavender-deep)' }} />
              ) : (
                <FileText size={16} style={{ color: 'var(--cc-lavender-deep)' }} />
              )}
              <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600 }}>
                {profileTab === 'summary' ? "Heather's summary" : profileTab === 'activity' ? "Heather's activity" : 'Conversation log'}
              </h3>
              {profileTab === 'transcripts' && (
                <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>{conversationCount}</span>
              )}
              <div
                className="flex shrink-0 gap-0.5 rounded-full p-1"
                role="tablist"
                aria-label="Transcripts, summary or activity"
                style={{ background: 'var(--cc-paper-2)' }}
              >
                {(['transcripts', 'summary', 'activity'] as const).map((tab) => {
                  const selected = profileTab === tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setProfileTab(tab)}
                      className="rounded-full px-3.5 py-1.5 text-[13px] font-semibold transition-colors"
                      style={{
                        background: selected ? 'var(--cc-card)' : 'transparent',
                        border: selected ? '1px solid var(--cc-sky)' : '1px solid transparent',
                        color: selected ? 'var(--cc-ink)' : 'var(--cc-ink-soft)',
                        boxShadow: selected ? 'var(--cc-shadow-sm)' : 'none',
                      }}
                    >
                      {tab === 'transcripts' ? 'Transcripts' : tab === 'summary' ? 'Summary' : 'Activity'}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Scrollable body — fills the remaining height */}
            <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="cc-scroll min-h-0 flex-1 overflow-y-auto p-5 pb-10 sm:p-6 sm:pb-10">
              {profileTab === 'activity' ? (
                <HeatherActivityTimeline patientId={patientId} />
              ) : profileTab === 'summary' ? (
                topSummaries.length ? (
                  <div className="flex flex-col gap-5">
                    {(showAllSummary ? topSummaries : topSummaries.slice(0, 3)).map((s) => {
                      const details = [
                        ...(s.currentBaselines || []),
                        ...(s.activeBarriers || []),
                        ...(s.keyFacts || []),
                      ]
                        .map(memoryDetailText)
                        .filter(Boolean);
                      return (
                        <div key={s.id}>
                          <div className="cc-eyebrow mb-1">{TOPIC_LABEL[s.topic] ?? s.topic}</div>
                          <CareNoteSummary text={s.currentSummary} />
                          {details.length > 0 && (
                            <ul className="mt-2 space-y-1">
                              {details.slice(0, 4).map((detail, index) => (
                                <li key={index} className="flex gap-2 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
                                  <span aria-hidden="true" style={{ color: 'var(--cc-sky-deep)' }}>•</span>
                                  <span>{detail}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                    {topSummaries.length > 3 && (
                      <button
                        onClick={() => setShowAllSummary((v) => !v)}
                        className="self-start text-[13px] font-semibold hover:underline"
                        style={{ color: 'var(--cc-sky-deep)' }}
                      >
                        {showAllSummary ? 'Show less' : `Show ${topSummaries.length - 3} more topics`}
                      </button>
                    )}
                  </div>
                ) : medSummary.length ? (
                  <div className="flex flex-col gap-5">
                    {medSummary.map((s) => (
                      <div key={s.label}>
                        <div className="cc-eyebrow mb-1">{s.label}</div>
                        <CareNoteSummary text={s.text} />
                      </div>
                    ))}
                  </div>
                ) : (
                  <Empty text="No clinical summary on file yet. It populates after the first call, message, or case note." />
                )
              ) : (
                <>
                  {conversationCount ? (
                    <div className="flex flex-col gap-2">
                      {callsWithoutTranscripts.map((call) => (
                        <div
                          key={`call-${call.sessionId || call.callSid}`}
                          className="flex items-center justify-between gap-3 rounded-xl border px-4 py-3"
                          style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
                        >
                          {/* Two lines: channel + when, then the outcome pills —
                              one line could not hold both in the rail without
                              truncating the pills. */}
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                              <span className="shrink-0 rounded-md px-2 py-0.5 text-xs font-bold uppercase tracking-wide" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>
                                voice
                              </span>
                              <span className="cc-mono text-sm font-medium" style={{ color: 'var(--cc-ink)' }}>
                                {new Date(call.createdAt).toLocaleString()}
                              </span>
                            </div>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              <ReachedPill call={call} />
                              <span className="rounded-full px-2.5 py-0.5 text-xs font-semibold" style={outcomePillStyle(call)}>
                                {callOutcomeLabel(call)}
                              </span>
                            </div>
                          </div>
                          <span className="shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            No transcript
                          </span>
                        </div>
                      ))}
                      {sortedTranscripts.map((t) => {
                        const turns = (t.messages || []).filter((m) => m.role !== 'system');
                        const call = callByTranscriptId.get(t.id);
                        return (
                          <button
                            key={t.id}
                            onClick={() => setOpenTranscript(t)}
                            className="flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-left transition-colors hover:bg-[var(--cc-sky-bg)]"
                            style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                                <span className="shrink-0 rounded-md px-2 py-0.5 text-xs font-bold uppercase tracking-wide" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>
                                  {t.channel || 'web'}
                                </span>
                                <span className="cc-mono text-sm font-medium" style={{ color: 'var(--cc-ink)' }}>
                                  {new Date(t.startedAt).toLocaleString()}
                                </span>
                                <span className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                                  · {turns.length} {turns.length === 1 ? 'turn' : 'turns'}
                                </span>
                              </div>
                              {call && (
                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                  <ReachedPill call={call} />
                                  <span className="rounded-full px-2.5 py-0.5 text-xs font-semibold" style={outcomePillStyle(call)}>
                                    {callOutcomeLabel(call)}
                                  </span>
                                </div>
                              )}
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-1 text-[13px] font-semibold" style={{ color: 'var(--cc-sky-deep)' }}>
                              View <ChevronRight size={14} />
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <Empty text="No conversation transcripts on file yet." />
                  )}

                  {/* Recordings, tucked into the transcripts tab */}
                  <div className="mt-5 border-t pt-5" style={{ borderColor: 'var(--cc-line)' }}>
                    <CallRecordingsSection patientId={patientId} />
                  </div>
                </>
              )}
            </div>
            {/* Soft fade over the last 32px: content running under the bottom
                edge reads as "scrolls", not as a card that was cut off. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-8"
              style={{ background: 'linear-gradient(to bottom, rgba(255,255,255,0), var(--cc-card))' }}
            />
            </div>
          </motion.div>
                {DevPatientTestingPanel ? <DevPatientTestingPanel patientId={patientId} /> : null}
                {ClinicianInputCard ? <ClinicianInputCard patientId={patientId} /> : null}
              </div>
            </section>
          </div>
        </div>
      </PageShell>

      {/* Message composer */}
      {composerOpen && createPortal(
        <div className="cc-portal fixed inset-0 z-[999] flex items-end justify-center p-4 sm:items-center backdrop-blur-sm" style={{ ...PROFILE_TOKENS, background: 'rgba(31,43,55,0.45)' }} onClick={() => setComposerOpen(false)}>
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            onClick={(e) => e.stopPropagation()}
            className="cc-card w-full max-w-lg overflow-hidden rounded-[var(--cc-radius)] p-6"
            style={{ background: 'var(--cc-card)', boxShadow: 'var(--cc-shadow-lg)' }}
          >
            <div className="mb-4 flex items-center justify-between gap-3">
              <h3 className="cc-display min-w-0 truncate" style={{ fontSize: 18, fontWeight: 600 }}>Message {patientName(patient)}</h3>
              <button
                onClick={() => setComposerOpen(false)}
                aria-label="Close message composer"
                className="-mr-1 shrink-0 rounded-full p-1.5 transition-colors hover:bg-black/[.06]"
              >
                <X size={18} style={{ color: 'var(--cc-ink-soft)' }} />
              </button>
            </div>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={4}
              autoFocus
              placeholder="Write a short, clear message…"
              className="w-full resize-none rounded-xl p-3 text-[15px] leading-relaxed"
              style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
            />
            <div className="mt-4 flex justify-end gap-2">
              <ActionButton variant="ghost" onClick={() => setComposerOpen(false)}>Cancel</ActionButton>
              <ActionButton variant="primary" onClick={handleSend} disabled={!draft.trim() || busy || telephony.off}>
                <Send size={14} /> Send
              </ActionButton>
            </div>
          </motion.div>
        </div>,
        document.body
      )}

      {/* Transcript viewer */}
      {openTranscript && createPortal(
        (() => {
          const turns = (openTranscript.messages || []).filter((m) => m.role !== 'system');
          const channel = (openTranscript.channel || 'web') as 'sms' | 'voice' | 'web';
          const ChannelIcon = channel === 'voice' ? Phone : MessageSquare;
          const channelLabel = channel === 'voice' ? 'Voice call' : channel === 'sms' ? 'SMS' : 'Web chat';
          const thinking = callThinking && callThinking.transcriptId === openTranscript.id ? callThinking : null;
          const sideBySide = Boolean(thinking && showThinking);
          return (
            <div className="cc-portal fixed inset-0 z-[999] flex items-end justify-center p-4 sm:items-center backdrop-blur-sm" style={{ ...PROFILE_TOKENS, background: 'rgba(31,43,55,0.45)' }} onClick={() => setOpenTranscript(null)}>
              <motion.div
                initial={{ opacity: 0, y: 24, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
                onClick={(e) => e.stopPropagation()}
                className={`cc-card relative flex max-h-[86vh] w-full ${sideBySide ? 'max-w-6xl' : 'max-w-2xl'} flex-col overflow-hidden rounded-[var(--cc-radius)]`}
                style={{ background: 'var(--cc-paper)', boxShadow: 'var(--cc-shadow-lg)' }}
              >
                {/* Header — branded gradient wash */}
                <div
                  className="flex items-start justify-between gap-3 px-6 py-5"
                  style={{
                    background: 'linear-gradient(135deg, rgba(187,186,217,0.28), rgba(167,207,242,0.16) 55%, transparent)',
                    borderBottom: '1px solid var(--cc-line)',
                  }}
                >
                  <div className="flex items-center gap-3.5">
                    <span
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl"
                      style={{ background: 'rgba(111,110,168,0.16)', color: 'var(--cc-lavender-deep)' }}
                    >
                      <FileText size={20} />
                    </span>
                    <div className="min-w-0">
                      <h3 className="cc-display" style={{ fontSize: 18, fontWeight: 600, lineHeight: 1.2 }}>
                        Transcript · {patientName(patient)}
                      </h3>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        <span
                          className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold"
                          style={{ background: 'var(--cc-card)', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' }}
                        >
                          <ChannelIcon size={12} /> {channelLabel}
                        </span>
                        <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                          {turns.length} {turns.length === 1 ? 'turn' : 'turns'} · {new Date(openTranscript.startedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                        </span>
                        <CallIdChip callSid={openTranscript.callSid} />
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {thinking && (
                      <>
                        <button
                          type="button"
                          className="cc-btn cc-btn--sm"
                          onClick={() => setThinkingPromptIndex(0)}
                          title="The instructions Heather had when the call started"
                        >
                          <FileText size={13} /> Starting prompt
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn--sm"
                          onClick={() => setShowThinking((v) => !v)}
                          aria-pressed={showThinking}
                          title={thinkingCounts ? `${thinkingCounts.promptChanges} instruction changes · ${thinkingCounts.tools} checks` : undefined}
                        >
                          {showThinking ? 'Hide her thinking' : 'Show her thinking'}
                        </button>
                      </>
                    )}
                    <CopyTranscriptButton messages={turns} label="Copy" />
                    <button
                      onClick={() => setOpenTranscript(null)}
                      className="-mr-1 shrink-0 rounded-full p-1.5 transition-colors hover:bg-black/[.06]"
                      aria-label="Close transcript"
                    >
                      <X size={18} style={{ color: 'var(--cc-ink-soft)' }} />
                    </button>
                  </div>
                </div>

                {/* Body — conversation thread */}
                <div className="cc-scroll flex flex-col gap-4 overflow-y-auto px-6 py-5" style={{ background: 'var(--cc-paper-2)' }}>
                  {sideBySide && thinking && turns.length > 0 && (
                    <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-5 md:grid">
                      <div className="text-[12px] font-semibold uppercase tracking-wide" style={{ color: 'var(--cc-lavender-deep)' }}>
                        What Heather had in mind
                      </div>
                      <div className="text-[12px] font-semibold uppercase tracking-wide" style={{ color: 'var(--cc-ink-soft)' }}>
                        What was said
                      </div>
                    </div>
                  )}
                  {turns.length ? (
                    turns.map((m, i) =>
                      sideBySide && thinking ? (
                        <div key={i} className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:gap-5">
                          <div>
                            <ThinkingColumn items={thinking.beforeLine[String(i)] ?? []} onOpenPrompt={setThinkingPromptIndex} />
                          </div>
                          <div>
                            <TranscriptTurn message={m} patientInitials={initials(patient)} patientTier={risk.tier} />
                          </div>
                        </div>
                      ) : (
                        <TranscriptTurn key={i} message={m} patientInitials={initials(patient)} patientTier={risk.tier} />
                      )
                    )
                  ) : (
                    <div className="py-8">
                      <Empty text="This transcript has no patient-facing turns." />
                    </div>
                  )}
                  {sideBySide && thinking && thinking.afterLastLine.length > 0 && (
                    <div className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:gap-5">
                      <div>
                        <div className="mb-1.5 text-[12px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
                          After her last line
                        </div>
                        <ThinkingColumn items={thinking.afterLastLine} onOpenPrompt={setThinkingPromptIndex} />
                      </div>
                    </div>
                  )}
                </div>

                {thinking && thinkingPromptIndex !== null && (
                  <PromptViewer
                    prompts={thinking.prompts}
                    index={thinkingPromptIndex}
                    onIndex={setThinkingPromptIndex}
                    onClose={() => setThinkingPromptIndex(null)}
                    note="Recorded on the call: the exact instructions Heather was working from."
                  />
                )}

                {/* Pilot P0-5: two-reviewer study rubric, right where the reviewer just read */}
                {TranscriptReviewRubric ? <TranscriptReviewRubric transcriptId={openTranscript.id} /> : null}
              </motion.div>
            </div>
          );
        })(),
        document.body
      )}

      {/* Toast */}
      {toast && (
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          className="cc-card fixed bottom-6 left-1/2 z-50 -translate-x-1/2 px-4 py-3 text-sm font-medium"
          style={{ boxShadow: 'var(--cc-shadow-lg)' }}
        >
          {toast}
        </motion.div>
      )}

      {/* Edit demographics / phone */}
      {editView && (
        <EditPatientModal
          patient={patient}
          view={editView}
          isEdPatient={isEdPatient}
          onClose={() => setEditView(null)}
          onSaved={(updated) => {
            setPatient(updated);
            setEditView(null);
            flash('Patient details updated.');
          }}
        />
      )}

      {/* Add a medication (Nov 6, 2026) */}
      {addingMed && (
        <EditMedicationModal
          patientId={patientId}
          onClose={() => setAddingMed(false)}
          onSaved={() => {
            setAddingMed(false);
            flash('Medication added.');
            fetchMedications(patientId)
              .then((r) => setMedications(r.medications))
              .catch(() => {});
          }}
        />
      )}

      {/* Edit / discontinue a medication */}
      {editingMed && (
        <EditMedicationModal
          medication={editingMed}
          onClose={() => setEditingMed(null)}
          onSaved={() => {
            setEditingMed(null);
            flash('Medications updated.');
            fetchMedications(patientId)
              .then((r) => setMedications(r.medications))
              .catch(() => {});
          }}
        />
      )}
    </div>
  );
}

/**
 * One severity column of the Open Alerts panel: a centred "EMERGENCY - 2"
 * heading, a two-sentence roll-up, and a scrolling list of alerts.
 *
 * The list scrolls inside a fixed max height rather than growing the panel, so a
 * patient with a dozen open alerts cannot push the rest of the page down. Long
 * reasons wrap instead of overflowing sideways.
 */
function AlertColumn({
  heading,
  alerts,
  tone,
  callNumbers,
  onReview,
  paired,
  side,
}: {
  heading: string;
  alerts: Escalation[];
  tone: 'red' | 'amber';
  callNumbers: Map<string, number>;
  onReview: (id: string) => void;
  paired?: boolean;
  side?: 'left' | 'right';
}) {
  const colors = tierColor(tone);
  const summary = summarizeAlerts(alerts, callNumbers);
  const [showAllAlerts, setShowAllAlerts] = useState(false);
  // Capped rather than truncated: these are open clinical alerts, so the rest
  // stay one click away instead of being dropped from the page entirely.
  const visibleAlerts = showAllAlerts ? alerts : alerts.slice(0, ALERT_PREVIEW_COUNT);
  // Only the inner edge is padded, so column content still lines up with the
  // panel edge. Below `md` the columns stack, so the rule turns horizontal.
  const edge = !paired
    ? ''
    : side === 'right'
      ? 'mt-4 border-t pt-4 md:mt-0 md:border-l md:border-t-0 md:pl-6 md:pt-0'
      : 'md:pr-6';

  return (
    <div
      className={`min-w-0 ${edge}`}
      style={paired ? { borderColor: 'var(--cc-line)' } : undefined}
    >
      {/* Paired: headings centre over their own column so the two read as a
          matched pair either side of the rule, with the summary beneath.
          Alone: there is no pair to balance and centring a lone heading over a
          full-width list just strands it, so it sits left with the summary
          running alongside on the same line. */}
      {paired ? (
        <>
          <h4
            className="text-center text-[15px] font-extrabold uppercase tracking-wider"
            style={{ color: colors.fg }}
          >
            {heading} - {alerts.length}
          </h4>
          {summary && (
            <p
              className="mx-auto mb-3 mt-1 max-w-prose text-center text-[13px] leading-snug"
              style={{ color: 'var(--cc-ink-soft)' }}
            >
              {summary}
            </p>
          )}
        </>
      ) : (
        <div className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h4
            className="shrink-0 text-[15px] font-extrabold uppercase tracking-wider"
            style={{ color: colors.fg }}
          >
            {heading} - {alerts.length}
          </h4>
          {summary && (
            <>
              <span
                aria-hidden="true"
                className="shrink-0 text-[15px] font-light"
                style={{ color: colors.fg, opacity: 0.45 }}
              >
                |
              </span>
              <p
                className="min-w-0 flex-1 text-sm leading-snug"
                style={{ color: colors.fg }}
              >
                {summary}
              </p>
            </>
          )}
        </div>
      )}
      {/* Hairline-separated rows rather than nested cards — the same treatment as
          the medications panel. Boxes inside a panel that is itself a card read
          as clutter, and they were fighting the column divider.
          Indented as a block so the alerts hang under their column heading the
          way medications hang under their purpose heading.

          Scrolling applies ONLY when the two columns are side by side, where a
          capped height keeps them the same length and stops one from dragging
          the panel down. A single column has the full width to itself, so it
          just lists everything rather than hiding alerts behind a scrollbar. */}
      {/* pr-1 is unconditional: it keeps the Review button clear of the row edge
          (and of the scrollbar when the paired layout adds one). */}
      <div
        className={`flex flex-col gap-2.5 pl-4 pr-1 ${
          paired ? 'max-h-72 overflow-y-auto' : ''
        }`}
      >
        {visibleAlerts.map((alert) => {
          const callNumber = alert.transcriptId
            ? callNumbers.get(alert.transcriptId)
            : undefined;
          const origin = formatAlertOrigin(alert.createdAt, callNumber);
          return (
            <div
              key={alert.id}
              className="min-w-0 border-b pb-2.5 last:border-0"
              style={{ borderColor: 'var(--cc-line)' }}
            >
              {/* The button gets its own lane spanning the whole row, so the
                  description never flows underneath it. */}
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ background: colors.fg }}
                    />
                    <span
                      className="truncate text-[13px] font-semibold leading-tight"
                      style={{ color: 'var(--cc-ink-soft)' }}
                    >
                      {origin}
                    </span>
                  </div>
                  {/* Description hangs under the dot, aligned past it. */}
                  <p
                    className="mt-1 break-words pl-4 text-[15px] leading-snug"
                    style={{ color: 'var(--cc-ink)' }}
                  >
                    {stripVerboseDates(alert.reason)}
                  </p>
                </div>
                {/* Outlined so it reads as a control, and padded so the glyph
                    can never be clipped by the row edge or the scrollbar the
                    way the bare "Review →" arrow was. */}
                <button
                  onClick={() => onReview(alert.id)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-[10px] border px-3 py-2 text-[13px] font-semibold leading-none transition-colors hover:bg-[var(--cc-sky-bg)]"
                  style={{ color: 'var(--cc-sky-deep)', borderColor: 'var(--cc-line-strong)' }}
                >
                  Review <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
        {alerts.length > ALERT_PREVIEW_COUNT && (
          <button
            onClick={() => setShowAllAlerts((prev) => !prev)}
            className="self-start text-[13px] font-semibold hover:underline"
            style={{ color: 'var(--cc-sky-deep)' }}
          >
            {showAllAlerts ? 'Show fewer' : `Show all ${alerts.length} alerts`}
          </button>
        )}
      </div>
    </div>
  );
}

function Demo({ label, value, full }: { label: string; value?: string; full?: boolean }) {
  return (
    <div className={full ? 'col-span-full min-w-0' : 'min-w-0'}>
      <div className="cc-eyebrow mb-1">{label}</div>
      <p
        className="break-words text-sm leading-snug"
        style={{ color: value ? 'var(--cc-ink)' : 'var(--cc-ink-soft)' }}
      >
        {value || 'Not recorded'}
      </p>
    </div>
  );
}

/**
 * Renders the diagnosis as bullets when the value is a list of conditions, and
 * as a paragraph when it is a clinical narrative. `splitDiagnoses` decides which,
 * returning null for prose so a sentence is never chopped at its commas.
 */
function DiagnosisValue({ value }: { value?: string }) {
  const entries = splitDiagnoses(value);

  if (!value) {
    return (
      <p className="text-sm leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        Not recorded
      </p>
    );
  }

  if (!entries) {
    return (
      <p className="break-words text-sm leading-snug" style={{ color: 'var(--cc-ink)' }}>
        {value}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-1">
      {entries.map((entry, index) => (
        <li
          key={`${entry}-${index}`}
          className="flex gap-2 break-words text-sm leading-snug"
          style={{ color: 'var(--cc-ink)' }}
        >
          <span aria-hidden="true" style={{ color: 'var(--cc-sky-deep)' }}>
            •
          </span>
          <span className="min-w-0">{entry}</span>
        </li>
      ))}
    </ul>
  );
}

function Panel({
  icon,
  title,
  sub,
  action,
  children,
  collapsibleId,
}: {
  icon: React.ReactNode;
  title: string;
  sub?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
  collapsibleId?: string;
}) {
  const key = collapsibleId ? `cc-panel-${collapsibleId}` : null;
  const [open, setOpen] = useState(() =>
    key ? localStorage.getItem(key) !== 'false' : true
  );
  const toggle = () => {
    if (!key) return;
    const next = !open;
    setOpen(next);
    localStorage.setItem(key, String(next));
  };

  return (
    <div>
      <div
        className={`flex flex-wrap items-center gap-x-2 gap-y-2 ${open ? 'mb-4' : ''}`}
        style={collapsibleId ? { cursor: 'pointer', userSelect: 'none' } : undefined}
        onClick={collapsibleId ? toggle : undefined}
        role={collapsibleId ? 'button' : undefined}
        aria-expanded={collapsibleId ? open : undefined}
      >
        {icon}
        <h3
          className="cc-display min-w-0 flex-1 truncate"
          style={{ fontSize: 18, fontWeight: 600 }}
        >
          {title}
        </h3>
        {sub != null && (
          <span className="cc-mono shrink-0 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>{sub}</span>
        )}
        {action && (
          <span className="shrink-0" onClick={collapsibleId ? (e) => e.stopPropagation() : undefined}>
            {action}
          </span>
        )}
        {collapsibleId && (
          <ChevronRight
            size={16}
            style={{
              color: 'var(--cc-ink-soft)',
              transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
              transition: 'transform 0.2s ease',
              flexShrink: 0,
            }}
          />
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="body"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: 'hidden' }}
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** One transcript line: the shared bubble (also used by the /try tester page, Dec 7, 2026). */
function TranscriptTurn({
  message,
  patientInitials,
  patientTier,
}: {
  message: TranscriptMessage;
  patientInitials: string;
  patientTier: RiskTier;
}) {
  return <TranscriptBubble role={message.role} text={message.content} patientInitials={patientInitials} patientTier={patientTier} />;
}

function Empty({ text }: { text: string }) {
  return <p style={{ fontSize: 15, lineHeight: 1.5, color: 'var(--cc-ink-soft)' }}>{text}</p>;
}
