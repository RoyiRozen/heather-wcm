/**
 * Live call supervision card (FEATURE_LIVE_CALL_SUPERVISION).
 *
 * A supervised third-party call on the patient profile: truthful status, a
 * speaker-labelled live transcript (partial lines replaced in place by the
 * final ones), Heather's structured question to the care manager with the
 * server's deadline, End Call, and after the call what happened (observed
 * outcome, kept apart from task resolution), what is still open, the next
 * owner, acknowledgement and human closure.
 *
 * Live updates come from an authenticated per-call socket subscription; a
 * patient watch on the same socket (ids only) tells the card at once when a
 * supervised call for this patient starts or changes. The card also polls its
 * own REST routes (the socket's polling fallback never replays call events)
 * and refetches from its cursor on any gap. Controls
 * follow the server's per-viewer permissions; the server enforces them again.
 * Self-hiding: the routes 404 with the flag off, and the card renders nothing
 * without a recent supervised call.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { PhoneCall, PhoneOff } from 'lucide-react';
import {
  acknowledgeSupervisionHandoff,
  answerSupervisionQuestion,
  closeSupervisionHandoff,
  endSupervisedCall,
  getCallSupervisionStatus,
  getSupervisedTranscript,
  listPatientSupervisedCalls,
  type SupervisedCallView,
  type SupervisionServerEvent,
  type SupervisionTranscriptPage,
  type SupervisionTurn,
} from '../../api/call-supervision';
import { dashboardWS, type DashboardConnectionState } from '../../lib/dashboard-websocket';
import { describeCallStatus, describeUpdatesConnection, observedOutcomeLabel } from '../../../../../../packages/common/src/call-supervision/status';
import { displayTurns } from '../../../../../../packages/common/src/call-supervision/transcript';
import { SPEAKER_LABELS } from '../../../../../../packages/common/src/call-supervision/types';
import { HANDOFF_STATE_LABELS, RESOLUTION_LABELS, UNRESOLVED_LABELS } from '../../../../../../packages/common/src/call-supervision/labels';
import {
  EMPTY_SUPERVISION_CARD,
  END_CALL_CONFIRM_TEXT,
  TASK_RESOLUTION_NOTE,
  applyCallList,
  applySnapshotMessage,
  applySupervisionEvent,
  applyTranscriptPageFor,
  deadlineLabel,
  focusCall,
  isCallInProgress,
  isCallLinkLive,
  lineForPosition,
  needsReplay,
  newRequestKey,
  nextSupervisionPollDelayMs,
  pendingQuestion,
  questionStatusText,
  replayCursor,
  reportedOutcomeLineText,
  transcriptBehind,
  transcriptFor,
  transcriptLineNumbers,
  type SupervisionCardState,
} from '../../lib/command-center/callSupervision';
import { ActionButton, CardHeader } from './primitives';

const TONES = {
  live: { color: 'var(--cc-green)', bg: 'var(--cc-green-bg)' },
  pending: { color: 'var(--cc-sky-deep)', bg: 'var(--cc-sky-bg)' },
  problem: { color: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' },
  ended: { color: 'var(--cc-ink-soft)', bg: 'var(--cc-paper)' },
} as const;

function readStoredUserId(): string | null {
  try {
    const raw = localStorage.getItem('user');
    const parsed = raw ? (JSON.parse(raw) as { id?: unknown }) : null;
    return typeof parsed?.id === 'string' ? parsed.id : null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return message && message.length < 240 ? message : 'Something went wrong. The card has been refreshed.';
}

function Pill({ tone, children }: { tone: keyof typeof TONES; children: React.ReactNode }) {
  const t = TONES[tone];
  return (
    <span className="inline-flex items-center rounded-full px-2.5 py-1 font-semibold" style={{ fontSize: 12, color: t.color, background: t.bg }}>
      {children}
    </span>
  );
}

function TurnRow({ turn, line, callInProgress, linkLive }: { turn: SupervisionTurn; line: number | null; callInProgress: boolean; linkLive: boolean }) {
  const heather = turn.speaker === 'heather';
  return (
    <div className="flex gap-2.5 py-1.5">
      <span
        aria-hidden
        className="mt-0.5 inline-flex shrink-0 items-center justify-center rounded-full font-semibold"
        style={{
          width: 26,
          height: 26,
          fontSize: 11,
          color: heather ? 'var(--cc-lavender-deep)' : 'var(--cc-sky-deep)',
          background: heather ? 'var(--cc-lavender-bg)' : 'var(--cc-sky-bg)',
        }}
      >
        {heather ? 'H' : 'O'}
      </span>
      <div className="min-w-0">
        <div className="font-semibold" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
          {line !== null && (
            <span aria-label={`Line ${line}`} style={{ fontWeight: 500, color: 'var(--cc-ink-faint)' }}>
              {line} ·{' '}
            </span>
          )}
          {SPEAKER_LABELS[turn.speaker]}
          {!turn.final && (
            <span style={{ fontWeight: 500 }}>{linkLive ? ' (speaking)' : callInProgress ? ' (not saved yet)' : ' (cut off, not saved)'}</span>
          )}
          {turn.interrupted && <span style={{ fontWeight: 500 }}> (interrupted, some of this may not have been heard)</span>}
          {turn.final && !turn.persisted && <span style={{ fontWeight: 500 }}> (not saved)</span>}
        </div>
        <div style={{ fontSize: 14, color: turn.final ? 'var(--cc-ink)' : 'var(--cc-ink-soft)', fontStyle: turn.final ? 'normal' : 'italic' }}>{turn.text}</div>
      </div>
    </div>
  );
}

export default function LiveCallSupervisionCard({ patientId }: { patientId: string }) {
  // null until the server answered once: nothing (not even a socket message)
  // is sent for a feature that may be off.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [card, setCard] = useState<SupervisionCardState>(EMPTY_SUPERVISION_CARD);
  const cardRef = useRef<SupervisionCardState>(EMPTY_SUPERVISION_CARD);
  const [conn, setConn] = useState<DashboardConnectionState>(() => dashboardWS.connectionState());
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Server time minus browser time, from the list response: countdowns and the
  // "link silent" check compare server timestamps with server time.
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [loadedAt, setLoadedAt] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [closeForm, setCloseForm] = useState<{ resolution: 'resolved' | 'no_further_action' | 'handled_elsewhere'; note: string } | null>(null);
  const [userId] = useState(readStoredUserId);
  const replaying = useRef(false);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const endButtonRef = useRef<HTMLDivElement | null>(null);
  const resolutionRef = useRef<HTMLSelectElement | null>(null);
  const closeTaskRef = useRef<HTMLSpanElement | null>(null);

  const commit = useCallback((next: SupervisionCardState) => {
    cardRef.current = next;
    setCard(next);
  }, []);

  const load = useCallback(async () => {
    try {
      const { calls, serverNow } = await listPatientSupervisedCalls(patientId);
      const serverMs = serverNow ? Date.parse(serverNow) : Number.NaN;
      if (Number.isFinite(serverMs)) setClockOffsetMs(serverMs - Date.now());
      commit(applyCallList(cardRef.current, calls, Date.now()));
      setEnabled(true);
    } catch (error) {
      // Only a confirmed "feature off" hides the card. A 404 can also be a
      // transient patient read; any other failure is retried by the next poll.
      if ((error as { status?: number }).status === 404) {
        const status = await getCallSupervisionStatus().catch(() => null);
        if (status && status.enabled === false) setEnabled(false);
      }
    } finally {
      setLoadedAt(Date.now());
    }
  }, [patientId, commit]);

  const replay = useCallback(
    async (callId: string) => {
      if (replaying.current) return;
      replaying.current = true;
      try {
        for (let page = 0; page < 5; page += 1) {
          const result: SupervisionTranscriptPage = await getSupervisedTranscript(callId, replayCursor(cardRef.current, callId));
          commit(applyTranscriptPageFor(cardRef.current, callId, result));
          if (!result.hasMore) break;
        }
      } catch {
        // The next poll retries.
      } finally {
        replaying.current = false;
      }
    },
    [commit]
  );

  useEffect(() => {
    commit(EMPTY_SUPERVISION_CARD);
    setEnabled(null);
    void load();
  }, [patientId, load, commit]);

  useEffect(() => dashboardWS.onConnectionChange(setConn), []);
  useEffect(() => {
    if (dashboardWS.connectionState() === 'offline') void dashboardWS.connect().catch(() => undefined);
  }, []);

  const focus = focusCall(card);
  const focusId = focus?.id ?? null;
  const canRead = Boolean(focus?.permissions.viewTranscript);

  // A confirmation, a close form or an error belongs to the call it was opened for.
  useEffect(() => {
    setConfirmEnd(false);
    setCloseForm(null);
    setMessage(null);
  }, [focusId]);

  // Keyboard focus follows the controls that replace each other.
  useEffect(() => {
    // The least destructive choice gets the focus (a held Enter must not end the call).
    if (confirmEnd) confirmRef.current?.querySelector<HTMLButtonElement>('[data-keep-call] button')?.focus();
  }, [confirmEnd]);
  useEffect(() => {
    if (closeForm) resolutionRef.current?.focus();
  }, [closeForm !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live subscription for the focused call.
  useEffect(() => {
    if (!focusId || !canRead) return;
    const callId = focusId;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let denials = 0;
    let disposed = false;
    const subscribe = () => {
      // A late replay or retry of an effect that was cleaned up never subscribes again.
      if (disposed) return;
      if (dashboardWS.isSocketOpen()) {
        dashboardWS.send({ type: 'call_supervision:subscribe', callId, afterCursor: replayCursor(cardRef.current, callId) });
      }
    };
    const offSnapshot = dashboardWS.on('call_supervision:snapshot', (data: unknown) => {
      const d = data as { callId?: unknown } | null;
      if (d?.callId !== callId) return;
      denials = 0;
      commit(applySnapshotMessage(cardRef.current, data as Parameters<typeof applySnapshotMessage>[1]));
    });
    const offEvent = dashboardWS.on('call_supervision:event', (data: unknown) => {
      const event = data as SupervisionServerEvent | null;
      if (!event || event.callId !== callId) return;
      const { state, resync } = applySupervisionEvent(cardRef.current, event);
      commit(state);
      if (resync) {
        void replay(callId).then(subscribe);
      } else if (needsReplay(state, callId) || (event.kind === 'call' && transcriptBehind(state, event.call))) {
        void replay(callId);
      }
    });
    // The server refused or dropped this call's stream while the socket stays
    // open: catch up over REST and try again later (backed off), never sit
    // on a transcript that silently stopped.
    const offDenied = dashboardWS.on('call_supervision:denied', (data: unknown) => {
      const d = data as { callId?: unknown } | null;
      if (d?.callId !== callId) return;
      void replay(callId);
      if (retryTimer || denials >= 5) return;
      const delay = [5_000, 15_000, 60_000, 120_000, 300_000][denials];
      denials += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        subscribe();
      }, delay);
    });
    const offConnected = dashboardWS.on('connected', () => {
      subscribe();
      void load();
    });
    subscribe();
    // Without a live socket nothing would load the transcript until the next poll.
    if (!dashboardWS.isSocketOpen()) void replay(callId);
    return () => {
      disposed = true;
      offSnapshot();
      offEvent();
      offDenied();
      offConnected();
      if (retryTimer) clearTimeout(retryTimer);
      if (dashboardWS.isSocketOpen()) dashboardWS.send({ type: 'call_supervision:unsubscribe', callId });
    };
  }, [focusId, canRead, commit, load, replay]);

  // Patient watch: the server tells this page (ids only, authorized like a
  // subscribe) when a supervised call for THIS patient starts or changes, so a
  // new call shows at once instead of at the next poll. The focused call's own
  // subscription already carries its changes.
  useEffect(() => {
    if (enabled !== true) return;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const watch = () => {
      if (dashboardWS.isSocketOpen()) dashboardWS.send({ type: 'call_supervision:watch_patient', patientId });
    };
    const offChanged = dashboardWS.on('call_supervision:patient_calls_changed', (data: unknown) => {
      const d = data as { patientId?: unknown; callId?: unknown } | null;
      if (!d || d.patientId !== patientId || typeof d.callId !== 'string') return;
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        void load();
      }, 250);
    });
    const offConnected = dashboardWS.on('connected', watch);
    watch();
    return () => {
      offChanged();
      offConnected();
      if (pending) clearTimeout(pending);
      if (dashboardWS.isSocketOpen()) dashboardWS.send({ type: 'call_supervision:unwatch_patient', patientId });
    };
  }, [enabled, patientId, load]);

  // Re-arming REST poll (also the only source of updates when the socket is not live).
  const socketLive = conn === 'live';
  useEffect(() => {
    if (enabled === false) return;
    const delay = nextSupervisionPollDelayMs(focus, socketLive);
    const timer = setTimeout(() => {
      void (async () => {
        await load();
        const current = focusCall(cardRef.current);
        if (!current || !current.permissions.viewTranscript) return;
        if (!socketLive || needsReplay(cardRef.current, current.id) || transcriptBehind(cardRef.current, current)) await replay(current.id);
      })();
    }, delay);
    return () => clearTimeout(timer);
  }, [enabled, loadedAt, focus, socketLive, load, replay]);

  // Countdown and staleness ticker.
  useEffect(() => {
    if (!focusId) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [focusId]);

  const run = useCallback(
    async (label: string, action: () => Promise<{ call?: SupervisedCallView } | unknown>) => {
      setBusy(label);
      setMessage(null);
      try {
        const result = (await action()) as { call?: SupervisedCallView } | null;
        if (result && typeof result === 'object' && 'call' in result && result.call) commit(applyCallList(cardRef.current, [result.call, ...cardRef.current.calls.filter((c) => c.id !== result.call?.id)], Date.now()));
      } catch (error) {
        setMessage(errorMessage(error));
      } finally {
        setBusy(null);
        setConfirmEnd(false);
        void load();
      }
    },
    [commit, load]
  );

  if (enabled !== true || !focus) return null;

  const serverNowMs = nowMs + clockOffsetMs;
  const status = describeCallStatus(focus, serverNowMs);
  const turns = displayTurns(transcriptFor(card, focus.id));
  const question = pendingQuestion(focus);
  const past = focus.questions.filter((q) => q.state !== 'pending');
  const updates = status.live ? describeUpdatesConnection(socketLive ? 'live' : conn === 'polling' ? 'polling' : conn === 'offline' ? 'offline' : 'reconnecting') : null;
  const handoff = focus.handoff;
  const finished = status.terminal || Boolean(focus.observedOutcome);
  const lines = transcriptLineNumbers(turns);
  const lineFor = (position: number) => (canRead ? lineForPosition(lines, position, 'exact') : null);
  const reportedLine = canRead ? reportedOutcomeLineText(focus.evidence, (position) => lineForPosition(lines, position, 'at_or_before')) : null;
  const inProgress = isCallInProgress(focus);
  const linkLive = isCallLinkLive(focus);
  const emptyTranscript = focus.lastCursor > 0 ? 'Loading the transcript.' : inProgress ? 'Waiting for the first words.' : 'Nothing was transcribed.';
  const announcement = [status.label, question ? `Heather is asking: ${question.prompt}` : null].filter(Boolean).join('. ');

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-5 sm:p-6"
      style={inProgress ? { boxShadow: '0 0 0 1px var(--cc-sky)' } : undefined}
    >
      {/* Announced: the status and a new question only (not the countdown or partial lines). */}
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>
      <CardHeader
        icon={inProgress ? <PhoneCall size={16} style={{ color: 'var(--cc-sky-deep)' }} /> : <PhoneOff size={16} style={{ color: 'var(--cc-ink-faint)' }} />}
        title={inProgress ? 'Live call' : 'Supervised call'}
        count={focus.synthetic ? <Pill tone="pending">SYNTHETIC</Pill> : undefined}
        action={<Pill tone={status.tone}>{status.label}</Pill>}
      />
      <div className="mt-1.5" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
        Calling {focus.counterpartyLabel} · {focus.workflowLabel}
      </div>
      {status.detail && (
        <div className="mt-1" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
          {status.detail}
        </div>
      )}
      {updates && (
        <div className="mt-3 rounded-xl px-3 py-2" style={{ fontSize: 13, color: TONES.problem.color, background: TONES.problem.bg }}>
          {updates}
        </div>
      )}
      {message && (
        <div className="mt-3 rounded-xl px-3 py-2" style={{ fontSize: 13, color: 'var(--cc-red)', background: 'var(--cc-red-bg)' }} role="alert">
          {message}
        </div>
      )}

      <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-2">
        <section aria-label="Transcript">
          <div className="cc-display mb-1.5 font-semibold" style={{ fontSize: 14 }}>
            Transcript
          </div>
          <div className="max-h-80 overflow-y-auto rounded-xl px-3 py-2" style={{ border: '1px solid var(--cc-line)' }}>
            {!canRead ? (
              <div style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                {focus.transcriptState === 'purged' ? 'This transcript was deleted.' : 'You do not have access to this transcript.'}
              </div>
            ) : turns.length === 0 ? (
              <div style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>{emptyTranscript}</div>
            ) : (
              turns.map((turn) => (
                <TurnRow key={turn.turnKey} turn={turn} line={lines.get(turn.position) ?? null} callInProgress={inProgress} linkLive={linkLive} />
              ))
            )}
          </div>
          {focus.transcriptState === 'incomplete' && (
            <div className="mt-1" style={{ fontSize: 12, color: TONES.problem.color }}>
              Some lines could not be saved; the saved transcript may be incomplete.
            </div>
          )}
          <div className="mt-1.5" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
            Recording: {focus.recording.label}
          </div>
        </section>

        <section aria-label="Care manager">
          {question && (
            <div className="rounded-xl p-3" style={{ border: '1px solid var(--cc-sky)', background: 'var(--cc-sky-bg)' }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="cc-display font-semibold" style={{ fontSize: 14 }}>
                  Heather is asking
                </span>
                <Pill tone="pending">{deadlineLabel(question.deadlineAt, serverNowMs)}</Pill>
              </div>
              <div className="mt-1.5" style={{ fontSize: 14 }}>
                {question.prompt}
              </div>
              <div className="mt-1" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
                Owner: {question.ownerName ?? (question.ownerUserId ? 'name unavailable' : 'not assigned')}
                {question.ownerUserId && question.ownerUserId === userId ? ' (you)' : ''}
              </div>
              {question.canAnswer ? (
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {question.options.map((option) => (
                    <ActionButton
                      key={option.key}
                      variant="primary"
                      disabled={busy !== null}
                      onClick={() =>
                        void run('answer', () =>
                          answerSupervisionQuestion(question.id, {
                            callId: focus.id,
                            choice: option.key,
                            submissionKey: newRequestKey('answer'),
                            expectedVersion: question.version,
                          })
                        )
                      }
                    >
                      {option.label}
                    </ActionButton>
                  ))}
                </div>
              ) : (
                <div className="mt-2" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
                  Only the owner or a covering care manager can answer.
                </div>
              )}
            </div>
          )}

          {past.length > 0 && (
            <div className={question ? 'mt-3' : ''}>
              <div className="cc-display mb-1 font-semibold" style={{ fontSize: 14 }}>
                Questions on this call
              </div>
              <ul className="space-y-1.5" style={{ fontSize: 13 }}>
                {past.map((q) => (
                  <li key={q.id}>
                    <span className="font-semibold">{q.prompt}</span> {questionStatusText(q, { linkLive, lineFor })}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {status.live && focus.permissions.endCall && (
            <div className="mt-4">
              {focus.endRequest && focus.endLastError && focus.endRetryAvailable ? (
                <div>
                  <div style={{ fontSize: 13, color: TONES.problem.color }}>The hang-up did not go through yet. The call may still be connected.</div>
                  <div className="mt-2">
                    <ActionButton variant="danger" disabled={busy !== null} onClick={() => void run('end', () => endSupervisedCall(focus.id, newRequestKey('end')))}>
                      Try ending again
                    </ActionButton>
                  </div>
                </div>
              ) : focus.endRequest && focus.endLastError ? (
                <div style={{ fontSize: 13, color: TONES.problem.color }}>
                  The hang-up did not go through and cannot be retried from here. The call may still be connected: ask an admin to end it in the phone system.
                </div>
              ) : focus.endRequest ? (
                <div style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>End requested. Waiting for the phone system to confirm the call ended.</div>
              ) : confirmEnd ? (
                <div ref={confirmRef} className="rounded-xl p-3" style={{ border: '1px solid var(--cc-line-strong)' }}>
                  <div style={{ fontSize: 13 }}>{END_CALL_CONFIRM_TEXT}</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <ActionButton variant="danger" disabled={busy !== null} onClick={() => void run('end', () => endSupervisedCall(focus.id, newRequestKey('end')))}>
                      Yes, end the call
                    </ActionButton>
                    <span data-keep-call>
                      <ActionButton
                        onClick={() => {
                          setConfirmEnd(false);
                          setTimeout(() => endButtonRef.current?.querySelector('button')?.focus(), 0);
                        }}
                      >
                        Keep the call
                      </ActionButton>
                    </span>
                  </div>
                </div>
              ) : (
                <div ref={endButtonRef}>
                  <ActionButton variant="danger" disabled={busy !== null} onClick={() => setConfirmEnd(true)}>
                    End call
                  </ActionButton>
                </div>
              )}
            </div>
          )}

          {finished && (
            <div className={question || past.length > 0 ? 'mt-4' : ''}>
              <div className="cc-display font-semibold" style={{ fontSize: 14 }}>
                What happened on the call
              </div>
              <div className="mt-1" style={{ fontSize: 13 }}>
                {observedOutcomeLabel(focus.observedOutcome) ?? 'Waiting for the phone system to confirm how the call ended.'}
              </div>
              {focus.reportedOutcome && (
                <div className="mt-1" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                  Heather reported: {focus.reportedOutcome.summary}
                  {reportedLine ? ` ${reportedLine}` : ''}
                </div>
              )}
              {handoff ? (
                <div className="mt-3 rounded-xl p-3" style={{ border: '1px solid var(--cc-line)' }}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold" style={{ fontSize: 13 }}>
                      Next owner: {handoff.nextOwnerName ?? (handoff.nextOwnerUserId ? 'name unavailable' : 'not assigned')}
                      {handoff.nextOwnerUserId && handoff.nextOwnerUserId === userId ? ' (you)' : ''}
                    </span>
                    <Pill tone={handoff.state === 'closed' ? 'ended' : handoff.state === 'acknowledged' ? 'pending' : 'problem'}>
                      {handoff.state === 'closed' ? RESOLUTION_LABELS[handoff.resolution] : HANDOFF_STATE_LABELS[handoff.state]}
                    </Pill>
                  </div>
                  {handoff.unresolved.length > 0 ? (
                    <ul className="mt-2 list-disc pl-5" style={{ fontSize: 13 }}>
                      {handoff.unresolved.map((item, index) => (
                        <li key={`${item.code}-${item.questionId ?? index}`}>{UNRESOLVED_LABELS[item.code]}</li>
                      ))}
                    </ul>
                  ) : (
                    <div className="mt-2" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                      Nothing left open from the call itself.
                    </div>
                  )}
                  {handoff.state === 'closed' && (
                    <div className="mt-2" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
                      Closed by {handoff.closedByName ?? 'a care manager'}
                      {handoff.closureNote ? `: ${handoff.closureNote}` : ''}
                    </div>
                  )}
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    {handoff.canAcknowledge && (
                      <ActionButton variant="primary" disabled={busy !== null} onClick={() => void run('ack', () => acknowledgeSupervisionHandoff(handoff.id, focus.id))}>
                        Acknowledge
                      </ActionButton>
                    )}
                    {handoff.canClose && !closeForm && (
                      <span ref={closeTaskRef}>
                        <ActionButton onClick={() => setCloseForm({ resolution: handoff.unresolved.length ? 'handled_elsewhere' : 'resolved', note: '' })}>
                          Close the task
                        </ActionButton>
                      </span>
                    )}
                  </div>
                  {handoff.canClose && closeForm && (
                    <div className="mt-3 space-y-2">
                      <label className="block" style={{ fontSize: 13 }}>
                        <span className="font-semibold">Resolution</span>
                        <select
                          ref={resolutionRef}
                          className="mt-1 block w-full rounded-xl px-3 py-2"
                          style={{ border: '1px solid var(--cc-line-strong)', fontSize: 13 }}
                          value={closeForm.resolution}
                          onChange={(e) => setCloseForm({ ...closeForm, resolution: e.target.value as typeof closeForm.resolution })}
                        >
                          <option value="resolved">{RESOLUTION_LABELS.resolved}</option>
                          <option value="no_further_action">{RESOLUTION_LABELS.no_further_action}</option>
                          <option value="handled_elsewhere">{RESOLUTION_LABELS.handled_elsewhere}</option>
                        </select>
                      </label>
                      <label className="block" style={{ fontSize: 13 }}>
                        <span className="font-semibold">Note (optional)</span>
                        <textarea
                          className="mt-1 block w-full rounded-xl px-3 py-2"
                          style={{ border: '1px solid var(--cc-line-strong)', fontSize: 13 }}
                          maxLength={500}
                          rows={2}
                          value={closeForm.note}
                          onChange={(e) => setCloseForm({ ...closeForm, note: e.target.value })}
                        />
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <ActionButton
                          variant="primary"
                          disabled={busy !== null}
                          onClick={() =>
                            void run('close', async () => {
                              const result = await closeSupervisionHandoff(handoff.id, {
                                callId: focus.id,
                                resolution: closeForm.resolution,
                                note: closeForm.note.trim() ? closeForm.note.trim() : null,
                                expectedVersion: handoff.version,
                              });
                              setCloseForm(null);
                              return result;
                            })
                          }
                        >
                          Close
                        </ActionButton>
                        <ActionButton
                          onClick={() => {
                            setCloseForm(null);
                            setTimeout(() => closeTaskRef.current?.querySelector('button')?.focus(), 0);
                          }}
                        >
                          Cancel
                        </ActionButton>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="mt-2" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                  Preparing the handoff to the next owner.
                </div>
              )}
              <div className="mt-2" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
                {TASK_RESOLUTION_NOTE}
              </div>
            </div>
          )}
        </section>
      </div>
    </motion.div>
  );
}
