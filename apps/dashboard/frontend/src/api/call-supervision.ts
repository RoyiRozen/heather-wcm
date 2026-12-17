/**
 * Live call supervision API (FEATURE_LIVE_CALL_SUPERVISION). Thin apiFetch
 * wrappers over /api/call-supervision; the shapes are the shared, browser-safe
 * types in packages/common/src/call-supervision/types.ts. The server enforces
 * every rule; a 404 means "off, or not yours", a 409 carries the committed
 * state (already answered, too late, a different call, a stale screen).
 */
import { apiFetch } from '../api';
import type {
  HandoffResolution,
  SupervisedCallView,
  SupervisionQuestionView,
  SupervisionTranscriptPage,
} from '../../../../../packages/common/src/call-supervision/types';

export type {
  HandoffResolution,
  SupervisedCallView,
  SupervisionQuestionView,
  SupervisionServerEvent,
  SupervisionTranscriptPage,
  SupervisionTurn,
} from '../../../../../packages/common/src/call-supervision/types';

const base = '/api/call-supervision';
const id = (value: string) => encodeURIComponent(value);
const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

export const getCallSupervisionStatus = () => apiFetch<{ enabled: boolean }>(`${base}/status`);

export const listPatientSupervisedCalls = (patientId: string) =>
  apiFetch<{ calls: SupervisedCallView[]; serverNow?: string }>(`${base}/patients/${id(patientId)}/calls`);

export const getSupervisedCall = (callId: string) => apiFetch<{ call: SupervisedCallView }>(`${base}/calls/${id(callId)}`);

export const getSupervisedTranscript = (callId: string, afterCursor: number) =>
  apiFetch<SupervisionTranscriptPage>(`${base}/calls/${id(callId)}/transcript?afterCursor=${Math.max(0, Math.floor(afterCursor))}`);

export const endSupervisedCall = (callId: string, requestKey: string) =>
  apiFetch<{ call: SupervisedCallView; idempotent: boolean; hangup: string }>(`${base}/calls/${id(callId)}/end`, post({ requestKey, callId }));

export const answerSupervisionQuestion = (
  questionId: string,
  input: { callId: string; choice: string; submissionKey: string; expectedVersion: number }
) => apiFetch<{ question: SupervisionQuestionView; idempotent: boolean }>(`${base}/questions/${id(questionId)}/answer`, post(input));

export const acknowledgeSupervisionHandoff = (handoffId: string, callId: string) =>
  apiFetch<{ call: SupervisedCallView; idempotent: boolean }>(`${base}/handoffs/${id(handoffId)}/acknowledge`, post({ callId }));

export const closeSupervisionHandoff = (
  handoffId: string,
  input: { callId: string; resolution: Exclude<HandoffResolution, 'unresolved'>; note: string | null; expectedVersion: number }
) => apiFetch<{ call: SupervisedCallView; idempotent: boolean }>(`${base}/handoffs/${id(handoffId)}/close`, post(input));
