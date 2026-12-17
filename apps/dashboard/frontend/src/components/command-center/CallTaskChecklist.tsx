/**
 * Patient profile — "Call tasks", the live task checklist
 * (FEATURE_CALL_TASK_CHECKLIST).
 *
 * While Heather is on the phone with the patient, every action she branches
 * into shows up here as it happens: green when it went through, yellow while
 * it runs or waits on someone, red when it failed or is being retried. Alerts
 * stay yellow until the page or notice actually lands.
 *
 * Self-hiding: renders nothing with the flag off (the endpoint 404s) or when
 * the patient has no tracked call. Every row is a tool Heather really called
 * or an alert that really exists; the status words come from the server.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Clock3, ListChecks, LoaderCircle, RotateCw, X } from 'lucide-react';
import {
  getPatientCallTasks,
  type CallTaskChecklist as ChecklistResponse,
  type CallTaskItem,
  type CallTaskStatus,
  type CallTaskUpdateEvent,
} from '../../api/call-tasks';
import { dashboardWS } from '../../lib/dashboard-websocket';
import {
  applyLiveTaskEvent,
  attemptNote,
  countByStatus,
  formatCallTime,
  fromResponse,
  isWorking,
  nextPollDelayMs,
  STATUS_ORDER,
  STATUS_TONE,
  type ChecklistState,
} from '../../lib/command-center/callTasks';
import { CardHeader } from './primitives';

const EMPTY: ChecklistState = { call: null, tasks: [] };

const COUNT_LABEL: Record<CallTaskStatus, string> = {
  done: 'done',
  pending: 'in progress',
  failed: 'failed',
};

function StatusIcon({ task }: { task: CallTaskItem }) {
  const tone = STATUS_TONE[task.status];
  const size = 15;
  let icon = <Check size={size} strokeWidth={2.75} aria-hidden />;
  if (task.reason === 'retrying') icon = <RotateCw size={size} strokeWidth={2.5} className="animate-spin" aria-hidden />;
  else if (task.status === 'failed') icon = <X size={size} strokeWidth={2.75} aria-hidden />;
  else if (isWorking(task)) icon = <LoaderCircle size={size} strokeWidth={2.5} className="animate-spin" aria-hidden />;
  else if (task.status === 'pending') icon = <Clock3 size={size} strokeWidth={2.5} aria-hidden />;
  return (
    <motion.span
      key={`${task.status}-${task.reason}`}
      initial={{ scale: 0.6, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 22 }}
      className="mt-0.5 flex shrink-0 items-center justify-center rounded-full"
      style={{ width: 28, height: 28, background: tone.bg, color: tone.color }}
    >
      {icon}
    </motion.span>
  );
}

function TaskRow({ task }: { task: CallTaskItem }) {
  const tone = STATUS_TONE[task.status];
  const note = attemptNote(task);
  return (
    <motion.li
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
      className="flex items-start gap-3 rounded-xl p-3"
      style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line)' }}
    >
      <StatusIcon task={task} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* The 9rem basis lets a long status pill drop under the label
              instead of squeezing the label onto two lines. */}
          <span className="min-w-0" style={{ flex: '1 1 9rem', fontSize: 15, fontWeight: 600, color: 'var(--cc-ink)' }}>
            {task.label}
          </span>
          <span
            className="shrink-0 rounded-full font-semibold"
            style={{ color: tone.color, background: tone.bg, fontSize: 12, padding: '3px 10px', whiteSpace: 'nowrap' }}
          >
            {task.statusText}
          </span>
        </div>
        {task.detail && (
          <p className="mt-0.5 break-words" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
            {task.detail}
          </p>
        )}
        {note && (
          <p className="mt-0.5" style={{ fontSize: 12, color: task.failures > 0 ? tone.color : 'var(--cc-ink-soft)' }}>
            {note}
          </p>
        )}
      </div>
    </motion.li>
  );
}

function LiveDot() {
  return (
    <span className="inline-flex items-center gap-1.5 font-semibold" style={{ fontSize: 12, color: STATUS_TONE.done.color }}>
      <span className="relative inline-flex" style={{ width: 8, height: 8 }}>
        <span
          className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60"
          style={{ background: STATUS_TONE.done.color }}
        />
        <span className="relative inline-flex rounded-full" style={{ width: 8, height: 8, background: STATUS_TONE.done.color }} />
      </span>
      Live
    </span>
  );
}

export default function CallTaskChecklist({ patientId }: { patientId: string }) {
  const [state, setState] = useState<ChecklistState>(EMPTY);
  const [calls, setCalls] = useState<ChecklistResponse['calls']>([]);
  const stateRef = useRef<ChecklistState>(EMPTY);
  const refetchTimer = useRef<number | null>(null);

  const commit = useCallback((next: ChecklistState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const load = useCallback(
    async (sessionId?: string, opts: { chosen?: boolean } = {}) => {
      try {
        const res = await getPatientCallTasks(patientId, sessionId);
        // A background refetch must not undo a newer call that a live event
        // switched to while it was in flight. A call the user picked always wins.
        const current = stateRef.current.call?.sessionId;
        if (!opts.chosen && sessionId && current && current !== sessionId) return;
        setCalls(res.calls);
        commit(fromResponse(res));
      } catch {
        // Flag off (404) or a transient error: keep whatever is on screen.
      }
    },
    [patientId, commit]
  );

  const scheduleRefetch = useCallback(
    (delay = 1500) => {
      if (refetchTimer.current) window.clearTimeout(refetchTimer.current);
      refetchTimer.current = window.setTimeout(() => {
        void load(stateRef.current.call?.sessionId);
      }, delay);
    },
    [load]
  );

  useEffect(() => {
    commit(EMPTY);
    setCalls([]);
    void load();
  }, [patientId, load, commit]);

  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // The client falls back to polling on its own; the card polls too.
    });
    const offTask = dashboardWS.on('call_task:update', (payload: CallTaskUpdateEvent) => {
      const next = applyLiveTaskEvent(stateRef.current, payload, patientId);
      if (!next) return;
      commit(next);
      scheduleRefetch();
    });
    const offEscalation = dashboardWS.on('escalation:created', (payload: { patientId?: string; patient?: { id?: string } }) => {
      const pid = payload?.patientId ?? payload?.patient?.id;
      if (pid === patientId && stateRef.current.call) scheduleRefetch();
    });
    return () => {
      offTask();
      offEscalation();
      if (refetchTimer.current) window.clearTimeout(refetchTimer.current);
    };
  }, [patientId, commit, scheduleRefetch]);

  // Keep checking back while the call is live, and afterwards only while an
  // alert or booking is still yellow. Never forever (see nextPollDelayMs).
  useEffect(() => {
    const delay = nextPollDelayMs(state, Date.now());
    if (delay === null) return;
    const id = window.setTimeout(() => void load(state.call?.sessionId), delay);
    return () => window.clearTimeout(id);
  }, [state, load]);

  if (!state.call || state.tasks.length === 0) return null;

  const counts = countByStatus(state.tasks);
  const total = state.tasks.length;
  const channelLabel = state.call.channel === 'web' ? 'Web call' : 'Phone call';

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-5 sm:p-6"
      id="call-tasks"
    >
      <CardHeader
        icon={<ListChecks size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />}
        title="Call tasks"
        count={`${counts.done} of ${total} done`}
        action={state.call.live ? <LiveDot /> : undefined}
      />

      <p className="mt-1 flex flex-wrap items-center gap-x-1.5" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
        <span>{state.call.live ? 'On the call now' : 'Last call'} ·</span>
        {calls.length > 1 ? (
          // The call's time doubles as the picker for earlier calls.
          <select
            aria-label="Show tasks from another call"
            value={state.call.sessionId}
            onChange={(e) => void load(e.target.value, { chosen: true })}
            className="cursor-pointer rounded-md"
            style={{
              fontSize: 13,
              padding: '1px 2px',
              border: '1px solid var(--cc-line)',
              background: 'var(--cc-card)',
              color: 'var(--cc-ink)',
            }}
          >
            {calls.map((c) => (
              <option key={c.sessionId} value={c.sessionId}>
                {formatCallTime(c.startedAt)}
                {c.channel === 'web' ? ' (web)' : ''}
              </option>
            ))}
          </select>
        ) : (
          <span>{formatCallTime(state.call.startedAt)}</span>
        )}
        <span>· {channelLabel}</span>
      </p>

      <div className="mt-3 flex flex-wrap gap-2" aria-label="Task summary">
        {STATUS_ORDER.map((status) => {
          const tone = STATUS_TONE[status];
          const n = counts[status];
          return (
            <span
              key={status}
              className="rounded-full font-semibold"
              style={{
                fontSize: 12,
                padding: '3px 10px',
                color: n > 0 ? tone.color : 'var(--cc-ink-faint)',
                background: n > 0 ? tone.bg : 'var(--cc-paper-2)',
              }}
            >
              {n} {COUNT_LABEL[status]}
            </span>
          );
        })}
      </div>

      <ul className="mt-4 flex flex-col gap-2" aria-live="polite">
        <AnimatePresence initial={false}>
          {state.tasks.map((task) => (
            <TaskRow key={task.id} task={task} />
          ))}
        </AnimatePresence>
      </ul>

      <p className="mt-3" style={{ fontSize: 12, color: 'var(--cc-ink-faint)' }}>
        Green means it went through. Yellow means it is running or waiting on someone. Red means it failed or Heather
        is trying again.
      </p>
    </motion.div>
  );
}
