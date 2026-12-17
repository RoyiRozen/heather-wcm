/**
 * Restart patient journey (admin only, no flag).
 *
 * An admin presses "Restart journey" on the patient profile and the patient is
 * put back to "just enrolled": the protocol they were on starts over from this
 * moment, everything outstanding is closed, and what Heather wrote about the
 * earlier journey (call and day summaries, conversation memory) is deleted so
 * the next call starts fresh. The record is NEVER deleted: transcripts,
 * messages, alerts, concerns, weights, medications, profile and consents stay.
 *
 * Order (the same rule as startOverEdTestPatient): ASSIGN FIRST, so a refused
 * or failed assignment leaves the patient exactly as it was. After that every
 * step is best-effort: a failure is logged, reported as a fixed warning code
 * and never undoes the assignment.
 *
 *   a. load the patient; 404 missing, 409 opted out
 *   b. pick the newest non-ad-hoc protocol (any status); 409 when none
 *   c. assign the same template, starting now, through assignProtocolToPatient
 *   d. cancel every other active/paused protocol (ad-hoc included, so any
 *      verification callback touchpoint goes too) in one transaction
 *   e. withdraw open verification loops (escalation-verification.ts stays the
 *      only writer of verificationState) and resolve every unresolved alert
 *   f. close the open pending items linked to those alerts (nothing else)
 *   g. resolve every other open concern, so Heather stops asking about them
 *   h. reset the stage fields so Heather does not treat them as mid-journey
 *   i. delete the journey context (summaries, conversation memory) in one
 *      transaction, so the Patient summary card and the next call start empty
 *   j. write the audit row and log ids and counts only
 */

import { createLogger } from '../../../../packages/common/src/logger';
import type {
  Escalation,
  NewPatientJourneyRestart,
  Patient,
  PatientProtocol,
  PendingItem,
} from '../../../../packages/storage/src/schema';
import type { ClearedJourneyContext } from '../../../../packages/storage/src/repositories/patient-journey-restart-repository';
import type { AssignProtocolActor, AssignProtocolInput, AssignProtocolResult } from './assign-protocol';

const logger = createLogger('restart-journey');

export const RESTART_JOURNEY_CONFIRMATION = 'RESTART';
export const RESTART_JOURNEY_CANCEL_REASON = 'journey_restart';
export const RESTART_JOURNEY_ESCALATION_NOTE = 'Closed: patient journey restarted by an admin.';
export const RESTART_JOURNEY_PENDING_ITEM_CLOSED_BY = 'journey_restart';
export const RESTART_JOURNEY_REASON_MAX = 500;
const ADHOC_PRESET_KEY = 'adhoc';

/** Fixed warning codes; never free text. */
export type RestartJourneyWarning =
  | 'cancel_protocols_failed'
  | 'verification_withdraw_failed'
  | 'escalation_close_failed'
  | 'concern_resolve_failed'
  | 'pending_item_close_failed'
  | 'stage_reset_failed'
  | 'journey_context_clear_failed'
  | 'audit_record_failed';

export interface RestartJourneyActor extends AssignProtocolActor {
  name?: string | null;
}

export interface RestartJourneyInput {
  patientId: string;
  actor: RestartJourneyActor;
  reason?: string | null;
  now?: Date;
}

export interface RestartJourneyResult {
  status: number;
  body: Record<string, unknown>;
}

/** Every side effect, injectable for tests. Defaults are the real repositories. */
export interface RestartJourneyDeps {
  findPatient(patientId: string): Promise<Patient | undefined>;
  listProtocols(patientId: string): Promise<PatientProtocol[]>;
  findTemplate(templateId: string): Promise<{ id: string; name: string; presetKey: string | null } | undefined>;
  assignProtocol(input: AssignProtocolInput, actor: AssignProtocolActor): Promise<AssignProtocolResult>;
  cancelProtocols(reason: string, protocolIds: string[]): Promise<{ ids: string[] }>;
  listEscalations(patientId: string): Promise<Escalation[]>;
  withdrawVerification(escalationId: string, opts: { at: Date; note?: string | null }): Promise<boolean>;
  resolveEscalation(escalationId: string, note: string, userId?: string): Promise<unknown>;
  resolveConcern(params: { concernId: string; escalationId: string; createdBy: string }): Promise<unknown>;
  listOpenConcernIds(patientId: string): Promise<string[]>;
  resolveConcernForRestart(params: { concernId: string; createdBy: string }): Promise<unknown>;
  findPendingItemsByEscalation(escalationId: string): Promise<PendingItem[]>;
  completePendingItem(itemId: string, closedBy: string): Promise<unknown>;
  clearCaseContext(caseContext: string | null | undefined): string | null;
  resetStage(patientId: string, input: { caseContext: string | null }): Promise<unknown>;
  clearJourneyContext(patientId: string, now: Date): Promise<ClearedJourneyContext>;
  recordRestart(row: NewPatientJourneyRestart): Promise<unknown>;
  /** FEATURE_PATIENT_SUMMARY: unsent after-call summaries are withdrawn (optional; flag off = 0). */
  withdrawPatientSummaries?(patientId: string, now: Date): Promise<number>;
}

async function loadDefaultDeps(): Promise<RestartJourneyDeps> {
  const [
    { patientRepository },
    { patientProtocolRepository },
    { protocolTemplateRepository },
    { escalationRepository },
    { clinicalConcernRepository },
    { pendingItemRepository },
    { patientJourneyRestartRepository },
    { clearInteractionFieldsFromCaseContext },
    { withdrawVerificationForRestart },
    { assignProtocolToPatient },
  ] = await Promise.all([
    import('../../../../packages/storage/src/repositories/patient-repository'),
    import('../../../../packages/storage/src/repositories/patient-protocol-repository'),
    import('../../../../packages/storage/src/repositories/protocol-template-repository'),
    import('../../../../packages/storage/src/repositories/escalation-repository'),
    import('../../../../packages/storage/src/repositories/clinical-concern-repository'),
    import('../../../../packages/storage/src/repositories/pending-item-repository'),
    import('../../../../packages/storage/src/repositories/patient-journey-restart-repository'),
    import('../../../../packages/storage/src/repositories/dev-patient-testing-repository'),
    import('../../../../packages/triage/src/escalation-verification'),
    import('./assign-protocol'),
  ]);
  return {
    findPatient: (id) => patientRepository.findById(id),
    listProtocols: (id) => patientProtocolRepository.findByPatientId(id),
    findTemplate: async (id) => {
      const template = await protocolTemplateRepository.findById(id);
      return template ? { id: template.id, name: template.name, presetKey: template.presetKey ?? null } : undefined;
    },
    assignProtocol: (input, actor) => assignProtocolToPatient(input, actor),
    cancelProtocols: (reason, protocolIds) => patientProtocolRepository.cancelAll(reason, { protocolIds }),
    listEscalations: (id) => escalationRepository.findByPatientId(id),
    withdrawVerification: (id, opts) => withdrawVerificationForRestart(id, opts),
    resolveEscalation: (id, note, userId) => escalationRepository.markAsResolved(id, note, userId),
    resolveConcern: (params) => clinicalConcernRepository.resolveByEscalationId(params),
    listOpenConcernIds: async (id) =>
      (await clinicalConcernRepository.findActiveByPatientId(id)).map((concern) => concern.id),
    resolveConcernForRestart: (params) => clinicalConcernRepository.resolveForJourneyRestart(params),
    findPendingItemsByEscalation: (id) => pendingItemRepository.findByEscalationId(id),
    completePendingItem: (id, closedBy) => pendingItemRepository.markCompleted(id, closedBy),
    clearCaseContext: (raw) => clearInteractionFieldsFromCaseContext(raw),
    resetStage: (id, input) => patientRepository.resetJourneyStage(id, input),
    clearJourneyContext: (id, now) => patientJourneyRestartRepository.clearJourneyContext(id, now),
    recordRestart: (row) => patientJourneyRestartRepository.record(row),
    withdrawPatientSummaries: async (id, now) => {
      const { withdrawUnsentSummariesForRestart } = await import('./patient-summary/restart');
      return withdrawUnsentSummariesForRestart(id, now);
    },
  };
}

const OPEN_VERIFICATION_STATES = new Set(['action_window', 'confirmation_due']);

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** The trimmed reason, capped; empty becomes null. */
export function normalizeRestartReason(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, RESTART_JOURNEY_REASON_MAX) : null;
}

export async function restartPatientJourney(
  input: RestartJourneyInput,
  injected?: RestartJourneyDeps
): Promise<RestartJourneyResult> {
  const deps: RestartJourneyDeps = injected ?? (await loadDefaultDeps());
  const { patientId, actor } = input;
  const now = input.now ?? new Date();
  const reason = normalizeRestartReason(input.reason);

  // a. The patient.
  const patient = await deps.findPatient(patientId);
  if (!patient) {
    return { status: 404, body: { error: 'Patient not found' } };
  }
  if (patient.optOutAt) {
    return {
      status: 409,
      body: {
        error: 'This patient opted out of messages. Restarting would contact them again, so it is refused.',
        code: 'PATIENT_OPTED_OUT',
      },
    };
  }

  // b. The protocol to restart: the newest non-ad-hoc one, any status.
  const protocols = await deps.listProtocols(patientId);
  const newestFirst = [...protocols].sort(
    (a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime()
  );
  let previous: PatientProtocol | null = null;
  for (const protocol of newestFirst) {
    if (!protocol.templateId) continue;
    const template = await deps.findTemplate(protocol.templateId);
    if (!template || template.presetKey === ADHOC_PRESET_KEY) continue;
    previous = protocol;
    break;
  }
  if (!previous || !previous.templateId) {
    return {
      status: 409,
      body: { error: 'This patient has no protocol to restart. Assign one first.', code: 'NO_PROTOCOL' },
    };
  }

  // Everything that could still dial or text before the restart.
  const liveBefore = protocols
    .filter((p) => p.status === 'active' || p.status === 'paused')
    .map((p) => p.id);

  // c. Assign FIRST. A refusal leaves the patient untouched.
  const assigned = await deps.assignProtocol(
    {
      patientId,
      templateId: previous.templateId,
      startDate: now,
      executeImmediately: false,
      replaceExisting: true,
      language: previous.language ?? null,
      caregiverPhone: previous.caregiverPhone ?? null,
      caregiverName: previous.caregiverName ?? null,
      caregiverMode: previous.caregiverMode ?? null,
    },
    actor
  );
  if (assigned.status !== 201) {
    logger.warn('Restart journey: assignment refused, patient unchanged', {
      patientId,
      templateId: previous.templateId,
      status: assigned.status,
      userId: actor.userId,
    });
    return { status: assigned.status, body: { ...assigned.body, patientUnchanged: true } };
  }
  const newProtocol = assigned.body.protocol as { id?: string } | undefined;
  const newProtocolId = newProtocol?.id ?? null;
  const template = assigned.body.template as { name?: string } | undefined;

  const warnings = new Set<RestartJourneyWarning>();

  // d. Cancel every other active/paused protocol, ad-hoc included. An ED
  // assignment with replaceExisting already cancelled the old ED arm, so the
  // list is re-read; both sets are reported.
  const cancelled = new Set<string>();
  try {
    const after = await deps.listProtocols(patientId);
    const stillLive = after
      .filter((p) => p.id !== newProtocolId && (p.status === 'active' || p.status === 'paused'))
      .map((p) => p.id);
    for (const id of liveBefore) {
      if (id !== newProtocolId && !stillLive.includes(id)) cancelled.add(id);
    }
    if (stillLive.length > 0) {
      const result = await deps.cancelProtocols(RESTART_JOURNEY_CANCEL_REASON, stillLive);
      for (const id of result.ids) cancelled.add(id);
    }
  } catch (error) {
    warnings.add('cancel_protocols_failed');
    logger.error('Restart journey: cancelling old protocols failed', { patientId, error: errorCode(error) });
  }

  // e. Alerts: withdraw open verification loops, resolve every unresolved alert.
  const withdrawnVerificationIds: string[] = [];
  const closedEscalationIds: string[] = [];
  let escalations: Escalation[] = [];
  try {
    escalations = await deps.listEscalations(patientId);
  } catch (error) {
    warnings.add('escalation_close_failed');
    logger.error('Restart journey: loading alerts failed', { patientId, error: errorCode(error) });
  }
  for (const escalation of escalations) {
    if (OPEN_VERIFICATION_STATES.has(escalation.verificationState)) {
      try {
        const withdrew = await deps.withdrawVerification(escalation.id, {
          at: now,
          note: actor.userId ? `by user ${actor.userId}` : null,
        });
        if (withdrew) withdrawnVerificationIds.push(escalation.id);
      } catch (error) {
        warnings.add('verification_withdraw_failed');
        logger.error('Restart journey: verification withdraw failed', {
          escalationId: escalation.id,
          error: errorCode(error),
        });
      }
    }
    if (escalation.status === 'resolved') continue;
    try {
      const note = escalation.reviewerNotes
        ? `${escalation.reviewerNotes}\n${RESTART_JOURNEY_ESCALATION_NOTE}`
        : RESTART_JOURNEY_ESCALATION_NOTE;
      await deps.resolveEscalation(escalation.id, note, actor.userId);
      closedEscalationIds.push(escalation.id);
    } catch (error) {
      warnings.add('escalation_close_failed');
      logger.error('Restart journey: closing an alert failed', {
        escalationId: escalation.id,
        error: errorCode(error),
      });
      continue;
    }
    if (escalation.concernId) {
      try {
        await deps.resolveConcern({
          concernId: escalation.concernId,
          escalationId: escalation.id,
          createdBy: actor.userId || RESTART_JOURNEY_CANCEL_REASON,
        });
      } catch (error) {
        warnings.add('concern_resolve_failed');
        logger.warn('Restart journey: resolving the linked concern failed', {
          escalationId: escalation.id,
          error: errorCode(error),
        });
      }
    }
  }

  // f. Close the open care-team tasks tied to those alerts. Nothing else.
  const closedPendingItemIds: string[] = [];
  for (const escalation of escalations) {
    try {
      const items = await deps.findPendingItemsByEscalation(escalation.id);
      for (const item of items) {
        if (item.status === 'completed') continue;
        try {
          await deps.completePendingItem(item.id, RESTART_JOURNEY_PENDING_ITEM_CLOSED_BY);
          closedPendingItemIds.push(item.id);
        } catch (error) {
          warnings.add('pending_item_close_failed');
          logger.error('Restart journey: closing a task failed', { itemId: item.id, error: errorCode(error) });
        }
      }
    } catch (error) {
      warnings.add('pending_item_close_failed');
      logger.error('Restart journey: loading tasks failed', { escalationId: escalation.id, error: errorCode(error) });
    }
  }

  // g. Every other open concern. Read after (e), so the ones closed with their
  // alert are already resolved and not listed again.
  const resolvedConcernIds: string[] = [];
  try {
    for (const concernId of await deps.listOpenConcernIds(patientId)) {
      try {
        await deps.resolveConcernForRestart({
          concernId,
          createdBy: actor.userId || RESTART_JOURNEY_CANCEL_REASON,
        });
        resolvedConcernIds.push(concernId);
      } catch (error) {
        warnings.add('concern_resolve_failed');
        logger.warn('Restart journey: resolving a concern failed', { concernId, error: errorCode(error) });
      }
    }
  } catch (error) {
    warnings.add('concern_resolve_failed');
    logger.error('Restart journey: loading concerns failed', { patientId, error: errorCode(error) });
  }

  // h. Stage back to "just enrolled".
  try {
    await deps.resetStage(patientId, { caseContext: deps.clearCaseContext(patient.caseContext) });
  } catch (error) {
    warnings.add('stage_reset_failed');
    logger.error('Restart journey: stage reset failed', { patientId, error: errorCode(error) });
  }

  // i. What Heather wrote about the earlier journey. All or nothing.
  let clearedContext: ClearedJourneyContext | null = null;
  try {
    clearedContext = await deps.clearJourneyContext(patientId, now);
  } catch (error) {
    warnings.add('journey_context_clear_failed');
    logger.error('Restart journey: clearing the journey context failed', { patientId, error: errorCode(error) });
  }

  // FEATURE_PATIENT_SUMMARY: nothing about the earlier journey is texted after
  // the restart (never throws; flag off = 0).
  if (deps.withdrawPatientSummaries) {
    const withdrawnSummaries = await deps.withdrawPatientSummaries(patientId, now).catch(() => 0);
    if (withdrawnSummaries > 0) logger.info('Restart journey: unsent patient summaries withdrawn', { patientId, count: withdrawnSummaries });
  }

  const cancelledProtocolIds = [...cancelled];

  // j. Audit row + one log line, ids and counts only.
  try {
    await deps.recordRestart({
      patientId,
      restartedByUserId: actor.userId ?? null,
      restartedByName: actor.name ? actor.name.slice(0, 150) : null,
      reason,
      templateId: previous.templateId,
      oldProtocolIds: cancelledProtocolIds,
      newProtocolId,
      closedEscalationIds,
      closedPendingItemIds,
      withdrawnVerificationIds,
      createdAt: now,
    });
  } catch (error) {
    warnings.add('audit_record_failed');
    logger.error('Restart journey: audit row failed', { patientId, error: errorCode(error) });
  }

  logger.info('Patient journey restarted', {
    callflowEvent: 'journey.restarted',
    patientId,
    userId: actor.userId,
    templateId: previous.templateId,
    newProtocolId,
    cancelledProtocols: cancelledProtocolIds.length,
    closedEscalations: closedEscalationIds.length,
    closedPendingItems: closedPendingItemIds.length,
    withdrawnVerifications: withdrawnVerificationIds.length,
    resolvedConcerns: resolvedConcernIds.length,
    clearedContext,
    warnings: [...warnings],
  });

  return {
    status: 201,
    body: {
      newProtocolId,
      templateId: previous.templateId,
      templateName: template?.name ?? null,
      scheduledFor: assigned.body.scheduledFor ?? null,
      cancelledProtocolIds,
      closedEscalationIds,
      closedPendingItemIds,
      withdrawnVerificationIds,
      resolvedConcernIds,
      clearedContext,
      warnings: [...warnings],
      restartedAt: now.toISOString(),
    },
  };
}
