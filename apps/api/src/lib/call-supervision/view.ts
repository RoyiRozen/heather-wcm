/**
 * Live call supervision: the viewer-specific call view and transcript pages.
 * Question wording comes from the reviewed catalog, answer labels from the
 * snapshot stored on the question, names are staff names only. Heather's
 * reported outcome is included only for viewers allowed to read the
 * transcript. Recording status is stated plainly (third-party calls are not
 * recorded; the synthetic demo has no audio at all).
 */
import { SPEAKER_LABELS } from '../../../../../packages/common/src/call-supervision/types';
import type {
  EvidenceRef,
  ObservedOutcome,
  RecordingStatus,
  SupervisedCallView,
  SupervisionHandoffView,
  SupervisionQuestionView,
  SupervisionTranscriptPage,
  SupervisionTurn,
  UnresolvedItem,
} from '../../../../../packages/common/src/call-supervision/types';
import { questionDefinition } from '../../../../../packages/triage/src/call-supervision/questions';
import type {
  CallSupervisionCallRow,
  CallSupervisionHandoffRow,
  CallSupervisionQuestionRow,
  CallSupervisionStore,
  CallSupervisionTurnRow,
} from '../../../../../packages/triage/src/call-supervision/store';
import { supervisedWorkflowByKey } from '../../../../../packages/triage/src/call-supervision/workflow';
import { coveragePolicyForCall, isCoveringCareManager, permissionsFor, type SupervisionActor } from './access';
import { MAX_HANGUP_ATTEMPTS } from './end-call';
import { isTerminalLifecycle } from '../../../../../packages/triage/src/call-supervision/types';
import type { CallSupervisionHub } from './hub';

export const TRANSCRIPT_PAGE_MAX = 200;

export interface ViewDeps {
  store: CallSupervisionStore;
  /** Staff display names for user ids (missing ids are left out). */
  names(userIds: readonly string[]): Promise<Map<string, string>>;
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

export { SPEAKER_LABELS };

const RECORDING_LABELS: Record<RecordingStatus, string> = {
  not_recorded: 'Not recorded. Third-party calls are not recorded.',
  synthetic_no_audio: 'Synthetic session: no audio exists.',
  processing: 'Recording is processing.',
  unavailable: 'Recording is unavailable.',
  available: 'Recording available.',
};

export function recordingFor(call: Pick<CallSupervisionCallRow, 'workflowKey' | 'synthetic'>): { status: RecordingStatus; label: string } {
  const workflow = supervisedWorkflowByKey(call.workflowKey);
  const status: RecordingStatus = call.synthetic || workflow?.recording === 'synthetic_no_audio' ? 'synthetic_no_audio' : 'not_recorded';
  return { status, label: RECORDING_LABELS[status] };
}

export function turnFromRow(row: CallSupervisionTurnRow): SupervisionTurn {
  return {
    turnKey: row.turnKey,
    speaker: row.speaker,
    text: row.text,
    revision: row.revision,
    final: true,
    position: row.position,
    cursor: row.cursor,
    interrupted: row.interrupted,
    startedAt: iso(row.startedAt),
    finalizedAt: iso(row.finalizedAt),
    persisted: true,
  };
}

function questionView(
  q: CallSupervisionQuestionRow,
  call: CallSupervisionCallRow,
  actor: SupervisionActor | null,
  names: Map<string, string>
): SupervisionQuestionView {
  const workflow = supervisedWorkflowByKey(q.workflowKey);
  const def = workflow ? questionDefinition(workflow, q.questionType) : null;
  const options = q.responseSchema?.options ?? [];
  const answerKey = q.answer?.choice ?? null;
  const answerLabel = answerKey ? options.find((o) => o.key === answerKey)?.label ?? answerKey : null;
  return {
    id: q.id,
    sequence: q.sequence,
    questionType: q.questionType,
    prompt: def?.promptForCareManager ?? 'Heather asked a question that is no longer in the catalog.',
    options: options.map((o) => ({ key: o.key, label: o.label })),
    state: q.state,
    deadlineAt: iso(q.deadlineAt) as string,
    askedAt: iso(q.askedAt) as string,
    ownerUserId: q.ownerUserId ?? '',
    ownerName: q.ownerUserId ? names.get(q.ownerUserId) ?? null : null,
    answer: answerKey && answerLabel ? { choice: answerKey, label: answerLabel } : null,
    answeredByUserId: q.answeredByUserId,
    answeredByName: q.answeredByUserId ? names.get(q.answeredByUserId) ?? null : null,
    answeredAt: iso(q.answeredAt),
    expiredAt: iso(q.expiredAt),
    cancelledAt: iso(q.cancelledAt),
    cancelReason: (q.cancelReason as SupervisionQuestionView['cancelReason']) ?? null,
    deliveredAt: iso(q.deliveredAt),
    deliveryKind: q.deliveryKind ?? null,
    relayPosition: q.state === 'answered' ? q.relayPosition ?? null : null,
    routedPendingItemId: q.routedPendingItemId,
    version: q.version,
    canAnswer: q.state === 'pending' && isCoveringCareManager(actor, call, q.ownerUserId, q.coveragePolicy),
  };
}

function handoffView(
  h: CallSupervisionHandoffRow,
  call: CallSupervisionCallRow,
  actor: SupervisionActor | null,
  names: Map<string, string>
): SupervisionHandoffView {
  const covering = isCoveringCareManager(actor, call, h.nextOwnerUserId, coveragePolicyForCall(call));
  return {
    id: h.id,
    state: h.state,
    resolution: h.resolution,
    nextOwnerUserId: h.nextOwnerUserId,
    nextOwnerName: h.nextOwnerUserId ? names.get(h.nextOwnerUserId) ?? null : null,
    unresolved: (h.unresolved ?? []) as UnresolvedItem[],
    followUpPendingItemId: h.followUpPendingItemId,
    acknowledgedAt: iso(h.acknowledgedAt),
    acknowledgedByName: h.acknowledgedByUserId ? names.get(h.acknowledgedByUserId) ?? null : null,
    closedAt: iso(h.closedAt),
    closedByName: h.closedByUserId ? names.get(h.closedByUserId) ?? null : null,
    closureNote: h.closureNote,
    version: h.version,
    canAcknowledge: covering && h.state === 'awaiting_acknowledgement',
    canClose: covering && h.state === 'acknowledged',
  };
}

export async function buildCallView(call: CallSupervisionCallRow, actor: SupervisionActor | null, deps: ViewDeps): Promise<SupervisedCallView> {
  const [questions, handoff, lastCursor] = await Promise.all([
    deps.store.listSupervisionQuestionsForCall(call.id),
    deps.store.findSupervisionHandoffByCallId(call.id),
    deps.store.maxSupervisionTurnCursor(call.id),
  ]);
  const ids = new Set<string>();
  for (const id of [call.ownerUserId, call.endRequestedByUserId, handoff?.nextOwnerUserId, handoff?.acknowledgedByUserId, handoff?.closedByUserId]) {
    if (id) ids.add(id);
  }
  for (const q of questions) for (const id of [q.ownerUserId, q.answeredByUserId]) if (id) ids.add(id);
  const names = await deps.names([...ids]).catch(() => new Map<string, string>());
  const permissions = permissionsFor(actor, call, handoff);
  const workflow = supervisedWorkflowByKey(call.workflowKey);
  const reported = call.reportedOutcome as { reached?: unknown; summary?: unknown; nextStep?: unknown } | null;
  return {
    id: call.id,
    patientId: call.patientId,
    organizationId: call.organizationId,
    workItem: { type: call.workItemType, id: call.workItemId },
    workflowKey: call.workflowKey,
    workflowLabel: workflow?.label ?? call.workflowKey,
    synthetic: call.synthetic,
    attemptNumber: call.attemptNumber,
    counterpartyLabel: call.counterpartyLabel,
    counterpartyKind: call.counterpartyKind,
    lifecycle: call.lifecycle,
    lifecycleSource: call.lifecycleSource,
    mediaState: call.mediaState,
    mediaLastSeenAt: iso(call.mediaLastSeenAt),
    createdAt: iso(call.createdAt) as string,
    startedAt: iso(call.startedAt),
    answeredAt: iso(call.answeredAt),
    endedAt: iso(call.endedAt),
    endRequest: call.endRequestedAt
      ? {
          requestedAt: iso(call.endRequestedAt) as string,
          requestedByName: call.endRequestedByUserId ? names.get(call.endRequestedByUserId) ?? null : null,
          reason: call.endReason,
        }
      : null,
    endLastError: call.endLastError,
    // The same rule End Call applies before claiming a retry.
    endRetryAvailable:
      Boolean(call.endRequestedAt) && call.endLastError !== null && call.endAttempts < MAX_HANGUP_ATTEMPTS && call.callSid !== null && !isTerminalLifecycle(call.lifecycle),
    mediaEndReason: call.mediaEndReason,
    observedOutcome: (call.observedOutcome as ObservedOutcome | null) ?? null,
    reportedOutcome:
      permissions.viewTranscript && reported && typeof reported.summary === 'string'
        ? {
            reached: String(reported.reached ?? ''),
            summary: reported.summary,
            nextStep: typeof reported.nextStep === 'string' ? reported.nextStep : '',
            reportedAt: iso(call.reportedOutcomeAt),
          }
        : null,
    evidence: (call.outcomeEvidence ?? []) as EvidenceRef[],
    transcriptState: call.transcriptState,
    lastCursor,
    recording: recordingFor(call),
    questions: questions.map((q) => questionView(q, call, actor, names)),
    handoff: handoff ? handoffView(handoff, call, actor, names) : null,
    permissions,
    version: call.version,
    viewRevision: call.version + questions.reduce((sum, q) => sum + q.version, 0) + (handoff?.version ?? 0),
  };
}

/** One page of persisted turns after a cursor, plus this process's live extras. */
export async function buildTranscriptPage(
  callId: string,
  afterCursor: number,
  limit: number,
  deps: { store: CallSupervisionStore; hub: CallSupervisionHub }
): Promise<SupervisionTranscriptPage> {
  const after = Number.isFinite(afterCursor) && afterCursor > 0 ? Math.floor(afterCursor) : 0;
  const size = Math.min(Math.max(1, Math.floor(limit) || TRANSCRIPT_PAGE_MAX), TRANSCRIPT_PAGE_MAX);
  // High-water mark first, then the list: a turn saved in between is listed, never skipped.
  const lastCursor = await deps.store.maxSupervisionTurnCursor(callId);
  const rows = await deps.store.listSupervisionTurns(callId, after, size + 1);
  return {
    callId,
    afterCursor: after,
    lastCursor,
    turns: rows.slice(0, size).map(turnFromRow),
    hasMore: rows.length > size,
    partials: deps.hub.liveExtras(callId),
  };
}
