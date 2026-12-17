/**
 * Navigator queue client — the exceptions Heather could not close herself.
 *
 * Mirrors `apps/api/src/metrics/navigator-queue.ts` (`buildNavigatorQueue`)
 * and the routes in `apps/api/src/routes/heather-activity.ts`
 * (`/navigator-queue`, `/navigator-queue/status`, `/actions/:id/approve`).
 * The server resolves the caller's own org scope, so no organizationId is
 * sent from the client — same pattern as `api/resolution-ledger.ts`.
 */
import { apiFetch } from '../api';

export interface NavigatorQueueApproval {
  id: string;
  patientLabel: string;
  summary: string;
  at: string;
}

export interface NavigatorQueueAction {
  type: 'acknowledge_escalation' | 'complete_pending_item' | 'open_patient' | 'place_call';
  label: string;
}

export interface NavigatorQueueHeatherDid {
  kind: string;
  summary: string;
  at: string;
}

export interface NavigatorQueueRow {
  id: string;
  patientId: string;
  patientLabel: string;
  reason: string;
  proposedAction: string;
  heatherAlreadyDid: NavigatorQueueHeatherDid[];
  promiseState: string;
  slaRemainingMinutes: number | null;
  promiseAtRisk: boolean;
  refType?: string;
  refId?: string;
  /** Close the loop: the care loop behind a care-loop handoff. */
  loop?: { kind: string; title: string; attemptLog: Array<{ at: string; text: string }> };
  actions: NavigatorQueueAction[];
}

export interface NavigatorQueueResponse {
  header: { handled: number; total: number; needYou: number; line: string };
  approvals: NavigatorQueueApproval[];
  rows: NavigatorQueueRow[];
}

export function fetchNavigatorQueueStatus(): Promise<{ enabled: boolean }> {
  return apiFetch('/api/heather-activity/navigator-queue/status');
}

export function fetchNavigatorQueue(): Promise<NavigatorQueueResponse> {
  return apiFetch('/api/heather-activity/navigator-queue');
}

/** POST /actions/:id/approve — optimistic UI disables the row; a 409 means it was already handled. */
export function approveNavigatorAction(id: string): Promise<unknown> {
  return apiFetch(`/api/heather-activity/actions/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
  });
}
