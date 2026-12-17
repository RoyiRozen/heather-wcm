/**
 * Loads one patient's ED episode out of the database and into the pure
 * `assembleEpisode` shape.
 *
 * TOUCHPOINT ↔ CALL LINKAGE. `call_records` carries no `scheduled_touchpoint_id`
 * column, so a call cannot be joined to the touchpoint that placed it directly.
 * The durable link is `interaction_checklists`, which `protocol-executor` writes
 * one of per call touchpoint and stamps with BOTH ids:
 *
 *   scheduled_protocol_touchpoints.id
 *     ← interaction_checklists.scheduled_touchpoint_id
 *       … interaction_checklists.call_record_id →
 *   call_records.id
 *
 * `linkCallRecordsToTouchpoints` walks that table so `assembleEpisode` can
 * resolve a touchpoint's real `reached` / `not_reached` outcome from the call's
 * own lifecycle instead of falling back to the touchpoint's `status` alone.
 *
 * LIMITATION: a call placed outside the protocol executor (a manual dashboard
 * dial, the legacy TwiML path without a checklist) writes no checklist row, so
 * it stays unlinked and the touchpoint falls back to its own `status` /
 * `outcome` columns — which `recordTouchpointOutcome` does write. That fallback
 * is correct but coarser: it cannot distinguish "completed after two attempts"
 * from "completed on the first".
 *
 * SMS touchpoints are never calls. For those, "reached" means the patient
 * replied: an inbound `messages` row within 24 hours of the touchpoint's
 * scheduled time (`smsReachedTouchpointIds`).
 */
import type {
  AppointmentFollowup,
  CallRecord,
  CoverageObservation,
  Escalation,
  FollowupRequirement,
  HeatherAction,
  Patient,
  PendingItem,
  ScheduledProtocolTouchpoint,
  TeachBackResult,
} from '../../../../packages/storage/src/db';
import { appointmentFollowupRepository } from '../../../../packages/storage/src/repositories/appointment-followup-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { coverageObservationRepository } from '../../../../packages/storage/src/repositories/coverage-observation-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { heatherActionRepository } from '../../../../packages/storage/src/repositories/heather-action-repository';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { shortId } from '../../../../packages/storage/src/lib/feedback-tasks-markdown';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../packages/storage/src/lib/local-time';
import { initialsOf } from '../reporting/heather-activity';
import { routingActionFrom } from '../metrics/resolution-ledger-loader';
import type { EpisodeActionRow, EpisodeInput } from './ed-episode';

export class EpisodeNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EpisodeNotFoundError';
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function patientTimeZone(patient: Pick<Patient, 'caseContext'>): string {
  if (!patient.caseContext) return DEFAULT_PATIENT_TIMEZONE;
  try {
    const context = record(JSON.parse(patient.caseContext));
    const candidate = text(context?.timeZone) ?? text(context?.timezone);
    return candidate && validTimeZone(candidate) ? candidate : DEFAULT_PATIENT_TIMEZONE;
  } catch {
    return DEFAULT_PATIENT_TIMEZONE;
  }
}

export function mapScheduledTouchpoint(
  row: ScheduledProtocolTouchpoint
): EpisodeInput['scheduledTouchpoints'][number] {
  const snapshot = record(row.definitionSnapshot);
  const channel = snapshot?.channel === 'sms' ? 'sms' : 'call';
  return {
    id: row.id,
    purpose: text(snapshot?.purpose) ?? text(snapshot?.title) ?? 'scheduled touchpoint',
    channel,
    scheduledFor: row.scheduledAt,
    status: row.status,
    definitionSnapshot: snapshot,
    transcriptId: text(snapshot?.transcriptId) ?? null,
  };
}

export function mapCallRecord(row: CallRecord): EpisodeInput['callRecords'][number] {
  return {
    id: row.id,
    startedAt: row.createdAt,
    outcome: row.callStatus,
    transcriptId: row.transcriptId,
  };
}

/** The two ids `protocol-executor` stamps on one interaction checklist row. */
export type ChecklistLinkRow = {
  callRecordId?: string | null;
  scheduledTouchpointId?: string | null;
};

/**
 * Stamp `scheduledTouchpointId` onto each mapped call record, using
 * `interaction_checklists` as the join table (see the module header).
 *
 * A call with no checklist row is returned unchanged, without an invented
 * link: `assembleEpisode` then reads the touchpoint's own status, which is the
 * documented fallback.
 */
export function linkCallRecordsToTouchpoints(
  calls: EpisodeInput['callRecords'],
  checklists: readonly ChecklistLinkRow[]
): EpisodeInput['callRecords'] {
  const touchpointByCallRecord = new Map<string, string>();
  for (const row of checklists) {
    if (row.callRecordId && row.scheduledTouchpointId) {
      touchpointByCallRecord.set(row.callRecordId, row.scheduledTouchpointId);
    }
  }
  if (touchpointByCallRecord.size === 0) return calls;
  return calls.map((call) => {
    const scheduledTouchpointId = touchpointByCallRecord.get(call.id);
    return scheduledTouchpointId ? { ...call, scheduledTouchpointId } : call;
  });
}

/** A reply inside this window counts as "the SMS touchpoint reached them". */
export const SMS_REPLY_REACHED_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The SMS touchpoints the patient actually answered: an inbound message within
 * 24 hours of the touchpoint's scheduled time. SMS touchpoints have no call
 * record, so without this every one of them reads as unreached however
 * promptly the patient replied.
 */
export function smsReachedTouchpointIds(
  touchpoints: EpisodeInput['scheduledTouchpoints'],
  messages: ReadonlyArray<{ direction?: string | null; createdAt: Date | string }>
): Set<string> {
  const inboundAt = messages
    .filter((message) => message.direction === 'inbound')
    .map((message) => new Date(message.createdAt).getTime())
    .filter((time) => Number.isFinite(time));
  const reached = new Set<string>();
  if (inboundAt.length === 0) return reached;

  for (const touchpoint of touchpoints) {
    if (touchpoint.channel !== 'sms') continue;
    const sentAt = new Date(touchpoint.scheduledFor).getTime();
    if (!Number.isFinite(sentAt)) continue;
    if (inboundAt.some((time) => time >= sentAt && time - sentAt <= SMS_REPLY_REACHED_WINDOW_MS)) {
      reached.add(touchpoint.id);
    }
  }
  return reached;
}

/**
 * Promote an SMS touchpoint whose status is still ambiguous ("pending",
 * "sent", anything `mapTouchpointStatus` reads as `upcoming`) to a reached
 * state, once the patient has replied. A touchpoint already carrying a
 * terminal status keeps it — the reply never overwrites a recorded outcome.
 */
export function applySmsReachStatus(
  touchpoints: EpisodeInput['scheduledTouchpoints'],
  reachedIds: ReadonlySet<string>
): EpisodeInput['scheduledTouchpoints'] {
  if (reachedIds.size === 0) return touchpoints;
  const AMBIGUOUS = new Set(['pending', 'sent', 'in_progress', 'scheduled']);
  return touchpoints.map((touchpoint) =>
    reachedIds.has(touchpoint.id) &&
    AMBIGUOUS.has(String(touchpoint.status).trim().toLowerCase())
      ? { ...touchpoint, status: 'reached' }
      : touchpoint
  );
}

const EPISODE_OUTCOMES = new Set<EpisodeActionRow['outcome']>([
  'done',
  'pending_verification',
  'verified',
  'failed',
  'superseded',
]);

export function mapHeatherAction(row: HeatherAction): EpisodeActionRow {
  const outcome = row.outcome && EPISODE_OUTCOMES.has(row.outcome as EpisodeActionRow['outcome'])
    ? (row.outcome as EpisodeActionRow['outcome'])
    : null;
  return {
    id: row.id,
    patientId: row.patientId,
    transcriptId: row.transcriptId,
    at: row.at,
    kind: row.kind,
    actor: row.actor,
    summary: row.summary,
    refType: row.refType,
    refId: row.refId,
    outcome,
    verification: row.verification,
    reason: row.reason,
    proposedAction: row.proposedAction,
    promisedToPatientAt: row.promisedToPatientAt,
    promiseKeptAt: row.promiseKeptAt,
  };
}

export function mapEscalation(row: Escalation): EpisodeInput['escalations'][number] {
  return {
    id: row.id,
    patientId: row.patientId,
    promptType: row.promptType,
    level: row.level,
    createdAt: row.createdAt,
    verificationState: row.verificationState,
    reviewedAt: row.reviewedAt,
    dispositionConfirmedVia: row.dispositionConfirmedVia,
    reviewedByRole: null,
  };
}

export function mapPendingItem(row: PendingItem): EpisodeInput['pendingItems'][number] {
  return {
    id: row.id,
    patientId: row.patientId,
    itemType: row.itemType,
    createdAt: row.createdAt,
    resolvedAt: row.completedAt,
    status: row.status,
    resolutionOwner: row.resolutionOwner,
    requiresPatientAction: row.requiresPatientAction,
    verifiedAt: row.verifiedAt,
    escalationId: row.escalationId,
  };
}

export function mapFollowupRequirement(
  row: FollowupRequirement
): EpisodeInput['requirements'][number] {
  return {
    id: row.id,
    patientId: row.patientId,
    requirementType: row.requirementType,
    specialty: row.specialty,
    status: row.status,
    bookedBy: row.bookedBy,
    scheduledAppointmentId: row.scheduledAppointmentId,
    dueBy: row.dueBy,
    routingAction: routingActionFrom(row.routing),
    createdAt: row.createdAt,
    statusChangedAt: row.statusChangedAt,
  };
}

export function mapCoverageObservation(
  row: CoverageObservation
): EpisodeInput['coverageObservations'][number] {
  return {
    id: row.id,
    patientId: row.patientId,
    source: row.source,
    payerClass: row.payerClass,
    matchesRecord: row.matchesRecord,
    recordedAt: row.recordedAt,
  };
}

export function mapTeachBackResult(row: TeachBackResult): EpisodeInput['teachBackRollup'][number] {
  return {
    id: row.id,
    patientId: row.patientId,
    itemKey: row.itemKey,
    outcome: row.outcome,
    reTaught: row.reTaught,
    required: row.required,
    createdAt: row.createdAt,
  };
}

export function mapAppointmentFollowup(
  row: AppointmentFollowup
): EpisodeInput['appointmentFollowups'][number] {
  return {
    id: row.sourceId,
    state: row.state,
    attendedAt: row.state === 'attended' ? row.closedAt ?? row.updatedAt : null,
  };
}

export async function loadEpisodeInput(patientId: string): Promise<EpisodeInput> {
  const [patient, activeProtocols, allProtocols] = await Promise.all([
    patientRepository.findById(patientId),
    patientProtocolRepository.findActiveByPatientId(patientId),
    patientProtocolRepository.findByPatientId(patientId),
  ]);
  if (!patient) throw new EpisodeNotFoundError('Patient not found');

  const protocol = activeProtocols[0] ?? allProtocols[0];
  if (!protocol) {
    throw new EpisodeNotFoundError('No protocol found for this patient');
  }

  const [
    protocolWithTemplate,
    scheduledTouchpoints,
    callRecords,
    heatherActions,
    escalations,
    pendingItems,
    requirements,
    coverageObservations,
    teachBackRollup,
    comprehensionRollup,
    appointmentFollowups,
    checklists,
    messages,
  ] = await Promise.all([
    patientProtocolRepository.findWithTemplate(protocol.id),
    patientProtocolRepository.findScheduledTouchpoints(protocol.id),
    callRecordRepository.findByPatientId(patientId),
    heatherActionRepository.listForPatient(patientId),
    escalationRepository.findByPatientId(patientId),
    pendingItemRepository.findByPatientId(patientId),
    followupRequirementRepository.listForPatient(patientId),
    coverageObservationRepository.listForPatient(patientId),
    teachBackRepository.listForPatient(patientId),
    teachBackRepository.comprehensionRollupForPatient(patientId),
    appointmentFollowupRepository.listForPatient(patientId),
    // The touchpoint ↔ call join table, and the inbound SMS that stand in for a
    // call outcome on an SMS touchpoint (see the module header).
    interactionChecklistRepository.findByPatientId(patientId).catch(() => []),
    messageRepository.findByPatientId(patientId, 200).catch(() => []),
  ]);
  if (!protocolWithTemplate) {
    throw new EpisodeNotFoundError('No protocol template found for this patient');
  }

  const mappedTouchpoints = scheduledTouchpoints.map(mapScheduledTouchpoint);

  return {
    protocol: {
      presetKey: protocolWithTemplate.template.presetKey ?? protocolWithTemplate.template.name,
      startDate: protocol.startDate,
    },
    patient: {
      initials: initialsOf(patient.firstName, patient.lastName),
      shortId: shortId(patient.id),
      timeZone: patientTimeZone(patient),
      language: patient.language,
      payer: patient.payer,
    },
    scheduledTouchpoints: applySmsReachStatus(
      mappedTouchpoints,
      smsReachedTouchpointIds(mappedTouchpoints, messages)
    ),
    callRecords: linkCallRecordsToTouchpoints(callRecords.map(mapCallRecord), checklists),
    heatherActions: heatherActions.map(mapHeatherAction),
    escalations: escalations.map(mapEscalation),
    pendingItems: pendingItems.map(mapPendingItem),
    requirements: requirements.map(mapFollowupRequirement),
    coverageObservations: coverageObservations.map(mapCoverageObservation),
    teachBackRollup: teachBackRollup.map(mapTeachBackResult),
    readerAgreementPct: comprehensionRollup.scoredAgreementPct,
    appointmentFollowups: appointmentFollowups.map(mapAppointmentFollowup),
    now: new Date(),
  };
}
