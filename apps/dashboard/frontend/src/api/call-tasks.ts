/**
 * Live task checklist client (FEATURE_CALL_TASK_CHECKLIST).
 *
 * Mirrors `apps/api/src/routes/call-tasks.ts` and the view built in
 * `apps/api/src/lib/call-tasks/model.ts`. The server resolves org scope; the
 * patient endpoint 404s with the flag off, which the card reads as "hide".
 */
import { apiFetch } from '../api';

export type CallTaskStatus = 'pending' | 'done' | 'failed';

export interface CallTaskItem {
  /** `${sessionId}:${taskKey}` — stable across live events and refetches. */
  id: string;
  taskKey: string;
  label: string;
  detail: string | null;
  status: CallTaskStatus;
  /** Machine reason (working, retrying, needs_confirmation, alert_sent, ...). */
  reason: string;
  /** The words shown in the status pill, chosen by the server. */
  statusText: string;
  attempts: number;
  failures: number;
  /** 'automatic' = an alert raised on the call without a tool Heather called. */
  source: 'heather' | 'automatic';
  startedAt: string;
  updatedAt: string;
}

export interface CallTaskCall {
  sessionId: string;
  channel: string;
  transcriptId: string | null;
  startedAt: string;
  live: boolean;
}

export interface CallTaskChecklist {
  patientId: string;
  call: CallTaskCall | null;
  calls: Array<{ sessionId: string; channel: string; startedAt: string }>;
  tasks: CallTaskItem[];
  counts: Record<CallTaskStatus, number>;
}

/** The `call_task:update` dashboard socket payload. */
export interface CallTaskUpdateEvent {
  patientId?: string;
  sessionId?: string;
  transcriptId?: string | null;
  channel?: string;
  task?: CallTaskItem;
}

export const getPatientCallTasks = (patientId: string, sessionId?: string) =>
  apiFetch<CallTaskChecklist>(
    `/api/call-tasks/patients/${patientId}${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`
  );
