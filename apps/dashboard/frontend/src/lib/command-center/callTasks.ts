/**
 * The live task checklist's pure halves: folding a live socket event into what
 * is on screen, when to refetch, and the words and colors for a row. No DOM.
 *
 * Colors follow the brand rule (CLAUDE.md): green / yellow / red are the warm
 * brand forms (sage, sand, deepened coral), never saturated traffic lights,
 * and status is a pill plus an icon, never a colored left stroke.
 */
import type {
  CallTaskCall,
  CallTaskChecklist,
  CallTaskItem,
  CallTaskStatus,
  CallTaskUpdateEvent,
} from '../../api/call-tasks';

export const STATUS_TONE: Record<CallTaskStatus, { color: string; bg: string; label: string }> = {
  done: { color: '#4E8C73', bg: '#E5F0EA', label: 'Done' },
  pending: { color: '#B57A43', bg: '#F8EADB', label: 'In progress' },
  failed: { color: '#D2553F', bg: '#FBE7E0', label: 'Failed' },
};

export const STATUS_ORDER: CallTaskStatus[] = ['done', 'pending', 'failed'];

/** A pending row that is actively running (spinner) rather than waiting on a person. */
export function isWorking(task: Pick<CallTaskItem, 'status' | 'reason'>): boolean {
  return (task.status === 'pending' && task.reason === 'working') || task.reason === 'retrying';
}

export function countByStatus(tasks: ReadonlyArray<Pick<CallTaskItem, 'status'>>): Record<CallTaskStatus, number> {
  const counts: Record<CallTaskStatus, number> = { done: 0, pending: 0, failed: 0 };
  for (const t of tasks) counts[t.status] += 1;
  return counts;
}

/**
 * The small line about tries. Silent for the common case (one try that
 * worked); says so plainly whenever a row needed more than one go, so a
 * green row that failed first is never mistaken for a clean one.
 */
export function attemptNote(task: Pick<CallTaskItem, 'status' | 'reason' | 'attempts' | 'failures'>): string | null {
  const { attempts, failures } = task;
  if (task.reason === 'retrying') return `Try ${attempts}`;
  if (task.status === 'done') {
    if (failures > 0) return `Failed ${failures === 1 ? 'once' : `${failures} times`}, then went through`;
    if (attempts > 1) return `Took ${attempts} tries`;
    return null;
  }
  if (task.status === 'failed' && attempts > 1) return `Tried ${attempts} times`;
  if (task.status === 'pending' && attempts > 1) return `Try ${attempts}`;
  return null;
}

export interface ChecklistState {
  call: CallTaskCall | null;
  tasks: CallTaskItem[];
}

function sortTasks(tasks: CallTaskItem[]): CallTaskItem[] {
  return [...tasks].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/**
 * Fold one `call_task:update` into the card, or return null when the event is
 * not for this patient / has no task. An event for a DIFFERENT call means a
 * new call has started: the card follows it (the point of the card is the call
 * happening now), starting from that event's row until the refetch fills in.
 */
export function applyLiveTaskEvent(
  state: ChecklistState,
  event: CallTaskUpdateEvent | null | undefined,
  patientId: string
): ChecklistState | null {
  if (!event || event.patientId !== patientId || !event.task || !event.sessionId) return null;
  const task = event.task;

  if (!state.call || state.call.sessionId !== event.sessionId) {
    return {
      call: {
        sessionId: event.sessionId,
        channel: event.channel ?? 'voice',
        transcriptId: event.transcriptId ?? null,
        startedAt: task.startedAt,
        live: true,
      },
      tasks: [task],
    };
  }

  const existing = state.tasks.find((t) => t.id === task.id);
  // Socket order is not guaranteed: never let an older update overwrite a newer one.
  if (existing && Date.parse(existing.updatedAt) > Date.parse(task.updatedAt)) return state;
  const tasks = existing ? state.tasks.map((t) => (t.id === task.id ? task : t)) : [...state.tasks, task];
  return {
    call: { ...state.call, live: true, transcriptId: state.call.transcriptId ?? event.transcriptId ?? null },
    tasks: sortTasks(tasks),
  };
}

export function fromResponse(res: CallTaskChecklist): ChecklistState {
  return { call: res.call, tasks: sortTasks(res.tasks) };
}

/** Stop checking back this long after the call's last change. */
export const POLL_GIVE_UP_MS = 30 * 60 * 1000;

/**
 * How long to wait before refetching, or null to stop. Live calls refresh
 * often; after the call, only while something is still yellow (a page that
 * has not landed yet), and never forever.
 */
export function nextPollDelayMs(state: ChecklistState, now: number): number | null {
  if (!state.call) return null;
  if (state.call.live) return 10_000;
  if (!state.tasks.some((t) => t.status === 'pending')) return null;
  const lastChange = state.tasks.reduce((max, t) => Math.max(max, Date.parse(t.updatedAt) || 0), 0);
  if (now - lastChange > POLL_GIVE_UP_MS) return null;
  return 30_000;
}

/** "Today, 10:42 AM" / "Sep 26, 3:05 PM" in the viewer's local time. */
export function formatCallTime(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `Today, ${time}`;
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}
