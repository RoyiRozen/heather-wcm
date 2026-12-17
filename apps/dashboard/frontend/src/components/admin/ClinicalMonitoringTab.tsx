import { useEffect, useRef, useState } from 'react';
import {
  api,
  type ClinicalMonitoringDetail,
  type ClinicalMonitoringSession,
  type ClinicalReviewCriterion,
  type MessageFeedback,
} from '../../api';
import { DashboardWebSocketClient } from '../../lib/dashboard-websocket';
import {
  formatCallPhase,
  isSessionLiveNow,
  sortSessionsLiveFirst,
} from '../../lib/clinical-monitoring-live';
import { Activity, MessageSquare, Minus, Plus } from 'lucide-react';
import CopyTranscriptButton from '../CopyTranscriptButton';
import { Spinner } from '../command-center/primitives';

const severityStyles = {
  emergency: 'bg-[#FBE7E0] text-[#8c3829] border-[#f5b3a2]',
  urgent: 'bg-[#F8EADB] text-[#774f2f] border-[#e5bf92]',
  moderate: 'bg-[#E6F1FB] text-[#33526f] border-[#cce3f7]',
} as const;

/** Live-call badge: pulsing sage dot + "Live" (+ current phase when known). */
function LiveBadge({ phase }: { phase?: string | null }) {
  const phaseLabel = formatCallPhase(phase);

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[#E5F0EA] px-2.5 py-1 text-xs font-semibold text-[#345c4c]">
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#4E8C73] opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-[#4E8C73]" />
      </span>
      Live{phaseLabel ? ` · ${phaseLabel}` : ''}
    </span>
  );
}

function formatPatientName(session: { patient: ClinicalMonitoringSession['patient'] }): string {
  if (!session.patient) {
    return 'Unknown patient';
  }

  const fullName = [session.patient.firstName, session.patient.lastName].filter(Boolean).join(' ').trim();
  return fullName || session.patient.phone;
}

function formatRelativeTime(value: string): string {
  const date = new Date(value);
  const diffMs = Date.now() - date.getTime();
  const diffMinutes = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMinutes / 60);

  if (diffMinutes < 1) {
    return 'Just now';
  }
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`;
  }
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }
  return `${Math.floor(diffHours / 24)}d ago`;
}

export default function ClinicalMonitoringTab() {
  const [sessions, setSessions] = useState<ClinicalMonitoringSession[]>([]);
  const [selectedTranscriptId, setSelectedTranscriptId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ClinicalMonitoringDetail | null>(null);
  const [rubric, setRubric] = useState<ClinicalReviewCriterion[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [liveOnly, setLiveOnly] = useState(false);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [savingMessageIndex, setSavingMessageIndex] = useState<number | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [overviewCommentDraft, setOverviewCommentDraft] = useState('');
  const selectedTranscriptIdRef = useRef<string | null>(null);
  const lastSessionsRefreshAtRef = useRef(0);

  selectedTranscriptIdRef.current = selectedTranscriptId;

  async function refreshSessions(options?: { silent?: boolean }) {
    try {
      lastSessionsRefreshAtRef.current = Date.now();
      if (!options?.silent) {
        setLoadingSessions(true);
      }
      setError(null);
      const response = await api.getClinicalMonitoringSessions(60, 0);
      setSessions(response.sessions);
      if (!selectedTranscriptIdRef.current && response.sessions.length > 0) {
        // Pop straight into the newest live call when something is live.
        const ordered = sortSessionsLiveFirst(response.sessions);
        setSelectedTranscriptId(ordered[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load monitoring sessions');
    } finally {
      setLoadingSessions(false);
    }
  }

  async function loadDetail(transcriptId: string) {
    try {
      setLoadingDetail(true);
      setError(null);
      const response = await api.getClinicalMonitoringTranscript(transcriptId);
      setDetail(response);
      setRubric(response.rubric);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load monitoring transcript');
    } finally {
      setLoadingDetail(false);
    }
  }

  useEffect(() => {
    void refreshSessions();

    api.getClinicalMonitoringRubric()
      .then((response) => setRubric(response.criteria))
      .catch((err) => {
        console.error('Failed to load clinical monitoring rubric', err);
      });
  }, []);

  useEffect(() => {
    if (!selectedTranscriptId) {
      setDetail(null);
      return;
    }

    void loadDetail(selectedTranscriptId);
  }, [selectedTranscriptId]);

  const hasLiveSessions = sessions.some((session) => isSessionLiveNow(session));

  // While calls are in flight, quietly re-poll so "Live now" (and phases)
  // stay honest after a call ends without a page reload.
  useEffect(() => {
    if (!hasLiveSessions) {
      return;
    }

    const interval = setInterval(() => {
      void refreshSessions({ silent: true });
    }, 15_000);

    return () => clearInterval(interval);
  }, [hasLiveSessions]);

  useEffect(() => {
    if (!detail) {
      setCommentDrafts({});
      setOverviewCommentDraft('');
      return;
    }

    const nextDrafts = Object.entries(detail.clinicalMonitoring.feedback).reduce<Record<string, string>>(
      (accumulator, [messageIndex, feedback]) => {
        accumulator[messageIndex] = feedback.comment || '';
        return accumulator;
      },
      {}
    );

    setCommentDrafts(nextDrafts);
    setOverviewCommentDraft(detail.clinicalMonitoring.overviewComment || '');
  }, [detail]);

  useEffect(() => {
    const client = new DashboardWebSocketClient();

    client.connect()
      .then(() => setConnected(true))
      .catch((err) => {
        console.error('Clinical monitoring websocket unavailable', err);
      });

    const unsubscribeTranscript = client.on('transcript:updated', (payload: any) => {
      setConnected(true);

      setSessions((current) => {
        const next = [...current];
        const index = next.findIndex((session) => session.id === payload.id);

        if (index === -1) {
          // A conversation we don't know about yet — usually a call that just
          // started. Re-pull the list (throttled) so it appears pinned as live.
          if (Date.now() - lastSessionsRefreshAtRef.current > 10_000) {
            void refreshSessions({ silent: true });
          }
          return current;
        }

        next[index] = {
          ...next[index],
          updatedAt: payload.updatedAt,
          messageCount: Array.isArray(payload.messages)
            ? payload.messages.filter((message: { role?: string }) => message.role !== 'system').length
            : next[index].messageCount,
          patient: payload.patient
            ? {
                id: payload.patient.id,
                firstName: payload.patient.firstName,
                lastName: payload.patient.lastName,
                phone: payload.patient.phone,
                mrn: payload.patient.mrn,
                diseasePhase: payload.patient.diseasePhase,
              }
            : next[index].patient,
          clinicalMonitoring: {
            ...next[index].clinicalMonitoring,
            ...(payload.clinicalMonitoring || {}),
            live: true,
          },
        };

        return next;
      });

      if (selectedTranscriptIdRef.current === payload.id) {
        void loadDetail(payload.id);
      }
    });

    const unsubscribeEscalation = client.on('escalation:created', () => {
      if (selectedTranscriptIdRef.current) {
        void loadDetail(selectedTranscriptIdRef.current);
      }
    });

    return () => {
      unsubscribeTranscript();
      unsubscribeEscalation();
      client.disconnect();
    };
  }, []);

  async function saveFeedback(
    messageIndex: number,
    updates: Partial<MessageFeedback> & { monitoringScoreDelta?: number; comment?: string }
  ) {
    if (!detail) {
      return;
    }

    const existing = detail.clinicalMonitoring.feedback[messageIndex];

    try {
      setSavingMessageIndex(messageIndex);
      await api.saveMessageFeedback({
        transcriptId: detail.id,
        messageIndex,
        rubricType: existing?.rubricType || 'clinical',
        monitoringScoreDelta:
          updates.monitoringScoreDelta !== undefined
            ? updates.monitoringScoreDelta
            : existing?.monitoringScoreDelta ?? 0,
        comment:
          updates.comment !== undefined
            ? updates.comment
            : existing?.comment || undefined,
        isConcerning:
          updates.monitoringScoreDelta !== undefined
            ? updates.monitoringScoreDelta < 0
            : existing?.isConcerning,
      });

      await loadDetail(detail.id);
      await refreshSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save monitoring feedback');
    } finally {
      setSavingMessageIndex(null);
    }
  }

  const liveCount = sessions.filter((session) => isSessionLiveNow(session)).length;

  const filteredSessions = sortSessionsLiveFirst(
    sessions.filter((session) => {
      if (liveOnly && !isSessionLiveNow(session)) {
        return false;
      }

      const query = searchQuery.toLowerCase().trim();
      if (!query) {
        return true;
      }

      return [
        formatPatientName(session),
        session.patient?.phone || '',
        session.patient?.mrn || '',
        session.conversationId,
      ]
        .join(' ')
        .toLowerCase()
        .includes(query);
    })
  );

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[290px_minmax(0,1fr)_300px]">
      <div className="cc-card overflow-hidden">
        <div className="border-b border-[var(--cc-line)] p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="cc-display text-[17px] font-semibold text-[var(--cc-slate)]">Clinical Monitoring</h2>
              <p className="mt-0.5 text-[13px] text-[var(--cc-ink-soft)]">Realtime transcript review, scoring, and rubric monitoring.</p>
            </div>
            <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${connected ? 'bg-[#E5F0EA] text-[#345c4c]' : 'bg-[#f3f4f6] text-[var(--cc-ink-soft)]'}`}>
              {connected ? 'Live' : 'Polling'}
            </span>
          </div>
          <input
            type="text"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search by patient, MRN, phone, or conversation"
            aria-label="Search monitored conversations"
            className="mt-4 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
          />
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setLiveOnly(false)}
              aria-pressed={!liveOnly}
              className="cc-chip"
            >
              All
            </button>
            <button
              type="button"
              onClick={() => setLiveOnly(true)}
              aria-pressed={liveOnly}
              className="cc-chip"
            >
              <span className="relative flex h-2 w-2">
                {liveCount > 0 && (
                  <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${liveOnly ? 'bg-white' : 'bg-[#4E8C73]'}`} />
                )}
                <span className={`relative inline-flex h-2 w-2 rounded-full ${liveOnly ? 'bg-white' : 'bg-[#4E8C73]'}`} />
              </span>
              Live now ({liveCount})
            </button>
          </div>
        </div>

        <div className="cc-scroll max-h-[820px] overflow-y-auto divide-y divide-[var(--cc-line)]">
          {loadingSessions ? (
            <div className="p-8" aria-label="Loading monitored conversations"><Spinner /></div>
          ) : filteredSessions.length === 0 ? (
            <div className="cc-empty">
              <Activity size={24} style={{ color: 'var(--cc-ink-faint)' }} />
              <strong>{liveOnly ? 'No live calls right now.' : 'No monitored conversations found.'}</strong>
            </div>
          ) : (
            filteredSessions.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => setSelectedTranscriptId(session.id)}
                className={`w-full px-5 py-4 text-left transition-colors ${selectedTranscriptId === session.id ? 'bg-[var(--cc-sky-bg)]' : 'hover:bg-[rgba(230,241,251,0.55)]'}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-[var(--cc-slate)]">{formatPatientName(session)}</p>
                    <p className="mt-1 break-words text-[13px] text-[var(--cc-ink-soft)]">
                      {session.patient?.phone || 'No phone'}{session.patient?.mrn ? ` • MRN ${session.patient.mrn}` : ''}
                    </p>
                    <p className="mt-1.5 text-[13px] text-[var(--cc-ink-soft)]">
                      {session.messageCount} messages • Updated {formatRelativeTime(session.updatedAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    {isSessionLiveNow(session) && <LiveBadge phase={session.clinicalMonitoring.phase} />}
                    {session.clinicalMonitoring.highestSeverity && (
                      <span className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-semibold ${severityStyles[session.clinicalMonitoring.highestSeverity]}`}>
                        {session.clinicalMonitoring.highestSeverity}
                      </span>
                    )}
                    <span className="cc-mono whitespace-nowrap text-xs font-semibold text-[var(--cc-sky-deeper)]">
                      Score {session.clinicalMonitoring.manualScore >= 0 ? '+' : ''}{session.clinicalMonitoring.manualScore}
                    </span>
                  </div>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="cc-card overflow-hidden">
        {!detail || loadingDetail ? (
          <div className="p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="cc-display text-[17px] font-semibold text-[var(--cc-slate)]">Transcript Review</h2>
            </div>
            {loadingDetail ? (
              <div className="py-6" aria-label="Loading transcript"><Spinner /></div>
            ) : (
              <div className="cc-empty">
                <MessageSquare size={24} style={{ color: 'var(--cc-ink-faint)' }} />
                <strong>Select a conversation to monitor.</strong>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="border-b border-[var(--cc-line)] p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="cc-display truncate text-[17px] font-semibold text-[var(--cc-slate)]">{formatPatientName(detail)}</h2>
                  <p className="text-[13px] text-[var(--cc-ink-soft)]">
                    {detail.patient?.phone || 'No phone'} • Started {new Date(detail.startedAt).toLocaleString()}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--cc-ink-soft)]">
                  {isSessionLiveNow(detail) && <LiveBadge phase={detail.clinicalMonitoring.phase} />}
                  <span>{detail.messageCount} messages</span>
                  {detail.channel && <span className="rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-semibold text-[var(--cc-ink-soft)]">{detail.channel}</span>}
                  <CopyTranscriptButton messages={detail.messages} label="Copy transcript" labels={{ assistant: 'Assistant' }} />
                </div>
              </div>
            </div>

            <div className="cc-scroll max-h-[820px] overflow-y-auto divide-y divide-[var(--cc-line)]">
              {detail.messages.map((message, index) => {
                const feedback = detail.clinicalMonitoring.feedback[index];
                const currentDelta = feedback?.monitoringScoreDelta ?? 0;
                const findings = detail.clinicalMonitoring.messageFindings.find(
                  (finding) => finding.messageIndex === index
                );

                return (
                  <div
                    key={`${index}-${message.role}`}
                    className={`p-5 ${message.role === 'user' ? 'bg-[rgba(230,241,251,0.45)]' : 'bg-white'}`}
                  >
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <span className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${message.role === 'user' ? 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deeper)]' : 'bg-[#FBE7E0] text-[#8c3829]'}`}>
                          {message.role === 'user' ? 'PT' : 'AI'}
                        </span>
                        <div>
                          <p className="text-sm font-semibold text-[var(--cc-slate)]">{message.role === 'user' ? 'Patient' : 'Assistant'}</p>
                          <p className="cc-mono text-xs text-[var(--cc-ink-soft)]">Message {index + 1}</p>
                        </div>
                      </div>
                      {findings?.matches?.length ? (
                        <div className="flex flex-wrap justify-end gap-2">
                          {findings.matches.map((match) => (
                            <span
                              key={match.criterionId}
                              className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${severityStyles[match.severity]}`}
                              title={match.criteria}
                            >
                              {match.name}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-[var(--cc-ink)]">{message.content}</p>

                    <div className="mt-4 rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] p-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void saveFeedback(index, { monitoringScoreDelta: currentDelta === 1 ? 0 : 1 })}
                            aria-label="Score +1"
                            aria-pressed={currentDelta === 1}
                            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${currentDelta === 1 ? 'border-[#cbe1d5] bg-[#E5F0EA] text-[#345c4c]' : 'border-[var(--cc-line-strong)] bg-white text-[var(--cc-ink-soft)] hover:bg-[#E5F0EA]'}`}
                          >
                            <Plus size={16} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveFeedback(index, { monitoringScoreDelta: currentDelta === -1 ? 0 : -1 })}
                            aria-label="Score -1"
                            aria-pressed={currentDelta === -1}
                            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${currentDelta === -1 ? 'border-[#f5b3a2] bg-[#FBE7E0] text-[#8c3829]' : 'border-[var(--cc-line-strong)] bg-white text-[var(--cc-ink-soft)] hover:bg-[#FBE7E0]'}`}
                          >
                            <Minus size={16} />
                          </button>
                          <span className="cc-mono text-[13px] font-semibold text-[var(--cc-ink-soft)]">
                            Manual score {currentDelta > 0 ? '+' : ''}{currentDelta}
                          </span>
                        </div>
                        {savingMessageIndex === index && (
                          <span className="text-[13px] text-[var(--cc-ink-soft)]">Saving…</span>
                        )}
                      </div>

                      <div className="mt-3 flex flex-col gap-2">
                        <textarea
                          value={commentDrafts[index] || ''}
                          onChange={(event) =>
                            setCommentDrafts((current) => ({ ...current, [index]: event.target.value }))
                          }
                          placeholder="Leave a monitoring note for this message"
                          rows={2}
                          className="w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
                        />
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => void saveFeedback(index, { comment: commentDrafts[index] || '' })}
                            className="cc-btn cc-btn--sm"
                          >
                            Save Comment
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      <div className="space-y-4">
        {error && (
          <div className="cc-banner cc-banner--error" role="alert">
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        <div className="cc-card p-5">
          <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Conversation Score</h3>
          <p className="cc-mono mt-2 text-[34px] font-semibold leading-none text-[var(--cc-sky-deep)]">
            {detail?.clinicalMonitoring.manualScore ?? 0}
          </p>
          <p className="mt-2 text-sm text-[var(--cc-ink-soft)]">
            {detail?.clinicalMonitoring.annotationCount ?? 0} annotations saved
          </p>
          {detail?.scorecard && (
            <div className="mt-4 rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] p-3">
              <p className="text-sm font-medium text-[var(--cc-slate)]">Automated scorecard</p>
              <p className="mt-2 text-sm text-[var(--cc-ink-soft)]">
                Overall {Math.round(detail.scorecard.overallScore)}/100 • {detail.scorecard.severity}
              </p>
            </div>
          )}
        </div>

        <div className="cc-card p-5">
          <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Conversation Note</h3>
          <textarea
            value={overviewCommentDraft}
            onChange={(event) => setOverviewCommentDraft(event.target.value)}
            rows={4}
            placeholder="Leave a transcript-level clinical monitoring note"
            className="mt-3 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
          />
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              disabled={!detail}
              onClick={() => void saveFeedback(-1, { comment: overviewCommentDraft })}
              className="cc-btn cc-btn--primary"
            >
              Save Note
            </button>
          </div>
        </div>

        <div className="cc-card p-5">
          <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Listener Findings</h3>
          <div className="mt-3 space-y-3">
            {detail?.clinicalMonitoring.matches?.length ? (
              detail.clinicalMonitoring.matches.map((match) => (
                <div key={match.criterionId} className="rounded-xl border border-[var(--cc-line)] bg-white p-3">
                  <div className="flex items-center justify-between gap-3">
                    <p className="font-medium text-[var(--cc-slate)]">{match.name}</p>
                    <span className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-semibold ${severityStyles[match.severity]}`}>
                      {match.severity}
                    </span>
                  </div>
                  <p className="mt-2 text-sm text-[var(--cc-ink-soft)]">{match.criteria}</p>
                  {match.evidence.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {match.evidence.map((evidence) => (
                        <span key={evidence} className="break-words rounded-lg bg-[#f3f4f6] px-2 py-1 text-xs text-[var(--cc-ink-soft)]">
                          {evidence}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            ) : (
              <p className="text-sm text-[var(--cc-ink-soft)]">No escalation criteria matched on the selected transcript.</p>
            )}
          </div>
        </div>

        <div className="cc-card p-5">
          <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Escalation Rubric</h3>
          <div className="cc-scroll mt-3 max-h-[360px] space-y-2 overflow-y-auto pr-1">
            {rubric.map((criterion) => (
              <div key={criterion.id} className="rounded-xl border border-[var(--cc-line)] bg-white p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium text-[var(--cc-slate)]">{criterion.name}</p>
                  <span className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-semibold ${severityStyles[criterion.severity]}`}>
                    {criterion.severity}
                  </span>
                </div>
                <p className="mt-2 text-[13px] leading-5 text-[var(--cc-ink-soft)]">{criterion.criteria}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="cc-card p-5">
          <h3 className="cc-display text-base font-semibold text-[var(--cc-slate)]">Linked Escalations</h3>
          <div className="mt-3 space-y-2">
            {detail?.escalations?.length ? (
              detail.escalations.map((escalation) => (
                <div key={escalation.id} className="rounded-xl border border-[var(--cc-line)] bg-white p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium text-[var(--cc-slate)]">{escalation.reason}</p>
                    <span className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-semibold ${severityStyles[escalation.level]}`}>
                      {escalation.level}
                    </span>
                  </div>
                  <p className="mt-2 text-[13px] text-[var(--cc-ink-soft)]">
                    {new Date(escalation.createdAt).toLocaleString()} • {escalation.status}
                  </p>
                </div>
              ))
            ) : (
              <p className="text-sm text-[var(--cc-ink-soft)]">No escalations linked to this transcript yet.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
