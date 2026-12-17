import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type Escalation,
  type Patient,
  getAllActiveProtocols,
  type ActiveProtocolWithDetails,
} from '../../api';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CalendarDays,
  ChevronDown,
  Inbox,
  MessageSquare,
  MessageSquareText,
  Phone,
  Siren,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import { CardHeader, PageHeader, PageShell, Spinner } from '../command-center/primitives';
import SummaryBar from './SummaryBar';
import TodayScheduleWidget, { type TouchpointItem } from './TodayScheduleWidget';
import QuickAssignWidget from './QuickAssignWidget';
import InitiateCallModal from '../InitiateCallModal';
import SendMessageModal from '../SendMessageModal';
import { useTelephony } from '../../lib/telephony';

interface FeedUpdateCard {
  id: string;
  patientId: string;
  patientName: string;
  summary: string;
  priority: 'normal' | 'attention' | 'urgent';
  timestamp: Date;
  patient: Patient | null;
  medicalSummary: string;
  followUpReason: string;
  escalationLevel?: Escalation['level'];
}

const GENERIC_SUMMARIES = [
  'interaction completed',
  'patient is all set',
  'no specific reason provided',
  'escalation flagged for review',
];

function isToday(dateStr: string): boolean {
  const date = new Date(dateStr);
  const now = new Date();

  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

function buildTodaySchedule(protocols: ActiveProtocolWithDetails[]): TouchpointItem[] {
  const items: TouchpointItem[] = [];
  const seen = new Set<string>();

  for (const protocol of protocols) {
    const patientName =
      [protocol.patient.firstName, protocol.patient.lastName].filter(Boolean).join(' ') || protocol.patient.phone;

    const addItem = (touchpoint: {
      id: string;
      scheduledAt: string;
      channel: string;
      purpose: string;
      status: string;
    }) => {
      if (seen.has(touchpoint.id)) return;
      seen.add(touchpoint.id);

      items.push({
        touchpointId: touchpoint.id,
        protocolId: protocol.id,
        patientName,
        patientId: protocol.patientId,
        scheduledAt: touchpoint.scheduledAt,
        channel: touchpoint.channel as 'call' | 'sms',
        purpose: touchpoint.purpose,
        status: touchpoint.status,
        protocolName: protocol.template.name,
      });
    };

    if (protocol.pendingTodayTouchpoints) {
      for (const touchpoint of protocol.pendingTodayTouchpoints) addItem(touchpoint);
    }

    if (protocol.nextTouchpoint && isToday(protocol.nextTouchpoint.scheduledAt)) {
      addItem(protocol.nextTouchpoint);
    }

    if (protocol.completedTodayTouchpoints) {
      for (const touchpoint of protocol.completedTodayTouchpoints) addItem(touchpoint);
    }
  }

  return items.sort((left, right) => new Date(left.scheduledAt).getTime() - new Date(right.scheduledAt).getTime());
}

function formatTimestamp(date: Date): string {
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function sanitizeText(text?: string | null): string {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function isGenericSnippet(text: string): boolean {
  const normalized = text.toLowerCase();
  return GENERIC_SUMMARIES.some((snippet) => normalized.includes(snippet));
}

function extractImportantSnippet(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const cleaned = sanitizeText(candidate);
    if (!cleaned || isGenericSnippet(cleaned)) continue;

    const parts = cleaned
      .split(/(?<=[.!?])\s+|\n+/)
      .map((part) => sanitizeText(part))
      .filter(Boolean)
      .filter((part) => !isGenericSnippet(part));

    const best = parts[0] || cleaned;
    if (best.length <= 220) return best;
    return `${best.slice(0, 217).trimEnd()}...`;
  }

  return 'No specific follow-up issue was isolated from the latest outreach.';
}

function deriveMedicalSummary(patient: Patient | null): string {
  if (!patient) return 'No medical summary available.';

  const rawContext = patient.caseContext;
  let context: Record<string, any> | null = null;

  if (rawContext) {
    try {
      context = typeof rawContext === 'string' ? JSON.parse(rawContext) : rawContext;
    } catch {
      context = null;
    }
  }

  const summaryCandidate =
    context?.backgroundInfo ||
    context?.caseManagerNotes ||
    context?.socialContext ||
    context?.summary;

  const summaryText = typeof summaryCandidate === 'string' ? summaryCandidate.trim() : '';
  if (summaryText) return summaryText;

  const age = patient.patientProfile?.age || context?.age;
  const gender = patient.patientProfile?.gender || context?.gender;
  const phase = patient.diseasePhase ? patient.diseasePhase.replace(/-/g, ' ') : 'ongoing follow-up';

  const fallbackParts = [
    age ? `${age}-year-old` : null,
    typeof gender === 'string' && gender.trim() ? gender.trim() : null,
    `patient in ${phase}`,
  ].filter(Boolean);

  return fallbackParts.length > 0
    ? `${fallbackParts.join(' ')}. Review the patient workspace for the full longitudinal record.`
    : 'No medical summary available.';
}

// Priority reads as a pill + tinted icon chip in the brand status colours
// (High Coral-deep / Watch sand / neutral) — never a coloured left stroke.
function getPriorityStyles(priority: FeedUpdateCard['priority']): { pill: string; chip: string; icon: LucideIcon } {
  if (priority === 'urgent') {
    return { pill: 'bg-[var(--cc-red-bg)] text-[#b04431]', chip: 'bg-[var(--cc-red-bg)] text-[var(--cc-red)]', icon: AlertTriangle };
  }
  if (priority === 'attention') {
    return { pill: 'bg-[var(--cc-amber-bg)] text-[#946237]', chip: 'bg-[var(--cc-amber-bg)] text-[var(--cc-amber)]', icon: AlertCircle };
  }
  return { pill: 'bg-[#f1f3f5] text-[var(--cc-ink-soft)]', chip: 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deep)]', icon: MessageSquareText };
}

function getPriorityLabel(priority: FeedUpdateCard['priority']): string {
  if (priority === 'attention') return 'Needs attention';
  return priority.charAt(0).toUpperCase() + priority.slice(1);
}

function getPriorityRank(priority: FeedUpdateCard['priority']): number {
  if (priority === 'urgent') return 0;
  if (priority === 'attention') return 1;
  return 2;
}

function getEscalationRank(level?: Escalation['level']): number {
  if (level === 'emergency') return 0;
  if (level === 'urgent') return 1;
  if (level === 'moderate') return 2;
  return 3;
}

function compareFeedUpdates(left: FeedUpdateCard, right: FeedUpdateCard): number {
  const escalationDiff = getEscalationRank(left.escalationLevel) - getEscalationRank(right.escalationLevel);
  if (escalationDiff !== 0) return escalationDiff;

  const priorityDiff = getPriorityRank(left.priority) - getPriorityRank(right.priority);
  if (priorityDiff !== 0) return priorityDiff;

  return right.timestamp.getTime() - left.timestamp.getTime();
}

function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function scrollToSection(id: string) {
  const element = document.getElementById(id);
  if (!element) return;

  element.scrollIntoView({
    behavior: 'smooth',
    block: 'start',
  });
}

function LatestUpdatesPanel({
  updates,
  loading,
  onRefresh,
}: {
  updates: FeedUpdateCard[];
  loading: boolean;
  onRefresh: () => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [callPatient, setCallPatient] = useState<Patient | null>(null);
  // Phone off for this site (TELEPHONY=off, WCM Phase I).
  const telephony = useTelephony();
  const [smsPatient, setSmsPatient] = useState<Patient | null>(null);

  const updatesIcon = <Activity size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden="true" />;

  if (loading) {
    return (
      <div id="latest-patient-updates" className="cc-card p-6">
        <CardHeader className="min-h-[36px] [&>h3]:mb-0" icon={updatesIcon} title="Latest Patient Updates" />
        <Spinner />
      </div>
    );
  }

  return (
    <div id="latest-patient-updates" className="cc-card p-6">
      <CardHeader className="min-h-[36px] [&>h3]:mb-0"
        icon={updatesIcon}
        title="Latest Patient Updates"
        action={
          updates.length > 0 ? (
            <span className="cc-mono inline-flex min-w-[28px] justify-center rounded-full bg-[var(--cc-sky-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--cc-sky-deeper)]">
              {updates.length}
            </span>
          ) : undefined
        }
      />
      <p className="mt-2 text-sm leading-6 text-[var(--cc-ink-soft)]">
        Prioritized summaries from recently completed conversations.
      </p>

      <div className="mt-5 space-y-3">
        {updates.length === 0 ? (
          <div className="cc-empty rounded-xl border border-dashed border-[var(--cc-line-strong)]">
            <Inbox size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden="true" />
            <strong>No new patient updates right now.</strong>
            <span>New summaries will appear here as conversations complete.</span>
          </div>
        ) : (
          updates.map((update, index) => {
            const priorityStyles = getPriorityStyles(update.priority);
            const PriorityIcon = priorityStyles.icon;
            const isExpanded = expandedId === update.id;

            return (
              <article
                key={update.id}
                className="group rounded-[14px] border border-[var(--cc-line)] bg-white p-5 text-left transition-all duration-200 hover:border-[var(--cc-sky-deep)] hover:shadow-[var(--cc-shadow-md)]"
                style={{ animationDelay: `${index * 60}ms` }}
              >
                <div className="flex items-start gap-4">
                  <span
                    className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${priorityStyles.chip}`}
                    aria-hidden="true"
                  >
                    <PriorityIcon size={18} />
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <p className="min-w-0 truncate text-base font-semibold text-[var(--cc-ink)]">{update.patientName}</p>
                        <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${priorityStyles.pill}`}>
                          {getPriorityLabel(update.priority)}
                        </span>
                        {update.escalationLevel && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border border-[var(--cc-line-strong)] bg-white px-2.5 py-1 text-xs font-medium capitalize text-[var(--cc-ink-soft)]"
                            title="Open escalation level"
                          >
                            <Siren size={12} aria-hidden="true" />
                            {update.escalationLevel}
                          </span>
                        )}
                      </div>
                      <span className="cc-mono shrink-0 pt-1 text-[13px] font-medium text-[var(--cc-ink-soft)]">
                        {formatTimestamp(update.timestamp)}
                      </span>
                    </div>

                    <p className="mt-2 line-clamp-2 break-words text-[15px] leading-6 text-[var(--cc-ink-soft)]">
                      {update.summary || update.followUpReason}
                    </p>

                    <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            navigate(`/patient/${update.patientId}`);
                          }}
                          className="cc-btn cc-btn--primary min-h-[40px]"
                        >
                          <UserRound size={16} aria-hidden="true" />
                          Engage
                        </button>
                        <button
                          type="button"
                          disabled={!update.patient || telephony.off}
                          title={telephony.reason ?? undefined}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (update.patient) setCallPatient(update.patient);
                          }}
                          className="cc-btn min-h-[40px]"
                        >
                          <Phone size={16} aria-hidden="true" />
                          Call
                        </button>
                        <button
                          type="button"
                          disabled={!update.patient || telephony.off}
                          title={telephony.reason ?? undefined}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (update.patient) setSmsPatient(update.patient);
                          }}
                          className="cc-btn min-h-[40px]"
                        >
                          <MessageSquare size={16} aria-hidden="true" />
                          SMS
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => setExpandedId((current) => (current === update.id ? null : update.id))}
                        aria-expanded={isExpanded}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-[var(--cc-sky-deep)] transition-colors hover:bg-[#f3f8fd] hover:text-[var(--cc-sky-deeper)]"
                      >
                        {isExpanded ? 'Hide details' : 'Show details'}
                        <ChevronDown
                          size={16}
                          aria-hidden="true"
                          style={{ transform: isExpanded ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease' }}
                        />
                      </button>
                    </div>
                  </div>
                </div>

                {isExpanded && (
                  <>
                    <div className="mt-5 grid gap-4 border-t border-[var(--cc-line)] pt-5 lg:grid-cols-3">
                      <div className="rounded-xl bg-[#f8f9fa] p-5">
                        <p className="cc-eyebrow">Recent Outreach</p>
                        <p className="mt-2 break-words text-[15px] leading-6 text-[var(--cc-ink)]">
                          {update.summary || 'No recent outreach summary is available for this patient.'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-[#f8f9fa] p-5">
                        <p className="cc-eyebrow">Medical Summary</p>
                        <p className="mt-2 break-words text-[15px] leading-6 text-[var(--cc-ink)]">
                          {update.medicalSummary}
                        </p>
                      </div>

                      <div className="rounded-xl bg-[#f8f9fa] p-5">
                        <p className="cc-eyebrow">Why Follow-Up Is Needed</p>
                        <p className="mt-2 break-words text-[15px] leading-6 text-[var(--cc-ink)]">
                          {update.followUpReason}
                        </p>
                      </div>
                    </div>

                    <div className="mt-4 flex justify-end">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          navigate(`/patient/${update.patientId}?tab=conversations`);
                        }}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-[var(--cc-sky-deep)] transition-colors hover:bg-[#f3f8fd] hover:text-[var(--cc-sky-deeper)]"
                      >
                        Open full conversation
                        <ArrowRight size={16} aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
              </article>
            );
          })
        )}
      </div>

      {callPatient && (
        <InitiateCallModal
          patient={callPatient}
          onClose={() => setCallPatient(null)}
          onInitiate={() => {
            onRefresh();
          }}
        />
      )}

      {smsPatient && (
        <SendMessageModal
          patient={smsPatient}
          onClose={() => setSmsPatient(null)}
          onSend={() => {
            onRefresh();
          }}
        />
      )}
    </div>
  );
}

export default function DashboardHome() {
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [updates, setUpdates] = useState<FeedUpdateCard[]>([]);
  const [todaySchedule, setTodaySchedule] = useState<TouchpointItem[]>([]);
  const [completedConversationsToday, setCompletedConversationsToday] = useState(0);
  const [loading, setLoading] = useState(true);

  const initialLoadDone = useRef(false);

  const fetchData = useCallback(async () => {
    try {
      if (!initialLoadDone.current) setLoading(true);

      const [escalationData, patientData, protocolData, feedUpdates, todayStats] = await Promise.all([
        api.getEscalations({ status: 'unreviewed' }),
        api.getPatients(),
        getAllActiveProtocols(),
        api.getFeedUpdates(6, 7),
        api.getTodayStats(),
      ]);

      setCompletedConversationsToday(todayStats.completedConversationsToday);

      const patientById = new Map(patientData.map((patient) => [patient.id, patient]));
      const escalationByPatient = new Map<string, Escalation>();

      [...escalationData]
        .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime())
        .forEach((escalation) => {
          if (!escalationByPatient.has(escalation.patientId)) {
            escalationByPatient.set(escalation.patientId, escalation);
          }
        });

      setEscalations(escalationData);
      setPatients(patientData);
      setTodaySchedule(buildTodaySchedule(protocolData.protocols));
      setUpdates(
        feedUpdates
          .map((update: any) => {
            const patient = patientById.get(update.patientId) || null;
            const escalation = update.patientId ? escalationByPatient.get(update.patientId) : undefined;
            const outreachSummary = extractImportantSnippet(update.summary, update.interactionSummary, update.patientMessage);

            return {
              id: update.id,
              patientId: update.patientId,
              patientName: (() => {
                const rawName = sanitizeText(update.patientName);
                if (rawName && rawName.toLowerCase() !== 'unknown patient' && rawName.toLowerCase() !== 'unknown') {
                  return rawName;
                }
                if (patient) {
                  const fullName = [patient.firstName, patient.lastName].filter(Boolean).join(' ');
                  return fullName || patient.phone || 'Maria Rodriguez';
                }
                return 'Maria Rodriguez';
              })(),
              summary: outreachSummary,
              priority: update.priority || 'normal',
              timestamp: new Date(update.timestamp),
              patient,
              medicalSummary: deriveMedicalSummary(patient),
              followUpReason: extractImportantSnippet(
                update.escalationReason,
                escalation?.reason,
                escalation?.messageContext,
                escalation?.recommendation,
                update.summary
              ),
              escalationLevel: update.escalationLevel || escalation?.level,
            } satisfies FeedUpdateCard;
          })
          .filter((update: FeedUpdateCard) => Boolean(update.patientId))
          .sort(compareFeedUpdates)
      );
    } catch (error) {
      console.error('Failed to load dashboard data:', error);
    } finally {
      setLoading(false);
      initialLoadDone.current = true;
    }
  }, []);

  useEffect(() => {
    void fetchData();

    const interval = setInterval(() => {
      void fetchData();
    }, 30_000);

    return () => clearInterval(interval);
  }, [fetchData]);

  const emergencyEscalations = useMemo(
    () => escalations.filter((escalation) => escalation.level === 'emergency').length,
    [escalations]
  );
  const callsToday = useMemo(() => todaySchedule.filter((item) => item.status === 'pending').length, [todaySchedule]);

  const todayLabel = new Date().toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });

  return (
    <>
      <PageShell>
        <PageHeader
          eyebrow="Care Team · Today"
          title="Today"
          sub={todayLabel}
          actions={
            <span className="inline-flex min-h-[36px] items-center gap-2 rounded-full border border-[var(--cc-line-strong)] bg-white px-3.5 text-[13px] font-medium text-[var(--cc-ink-soft)] shadow-[var(--cc-shadow-sm)]">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--cc-green)] opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--cc-green)]" />
              </span>
              Live · updates every 30s
            </span>
          }
        />

        <div className="mb-6">
          <SummaryBar
            emergencyEscalations={emergencyEscalations}
            callsToday={callsToday}
            completedToday={completedConversationsToday}
            onClickEscalations={() => navigate('/escalations')}
            onClickSchedule={() => navigate('/dashboard')}
            onClickCompleted={() => scrollToSection('latest-patient-updates')}
            extraCard={(
              <div className="cc-card flex h-full min-h-[152px] flex-col justify-between p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="cc-eyebrow pt-2">Calendar</p>
                    <p className="mt-3 text-xl font-semibold leading-tight text-[var(--cc-ink)]">{todayLabel}</p>
                  </div>
                  <span
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cc-lavender-bg)] text-[var(--cc-lavender-deep)]"
                    aria-hidden="true"
                  >
                    <CalendarDays size={18} />
                  </span>
                </div>
                <button type="button" onClick={() => navigate('/patients')} className="cc-btn mt-4 min-h-[40px] w-full">
                  Open patient roster
                </button>
              </div>
            )}
          />
        </div>

        <div className="space-y-6">
          <LatestUpdatesPanel updates={updates} loading={loading} onRefresh={fetchData} />

          <div className="grid grid-cols-1 items-stretch gap-6 xl:grid-cols-5">
            <div className="xl:col-span-3 [&>*]:h-full">
              <TodayScheduleWidget items={todaySchedule} loading={loading} onRefresh={fetchData} />
            </div>

            <div className="xl:col-span-2">
              <QuickAssignWidget
                patients={patients}
                loading={loading}
                onViewAll={() => navigate('/patients')}
              />
            </div>
          </div>
        </div>
      </PageShell>
    </>
  );
}
