import { createLogger } from '../../../../packages/common/src/logger';
import { endOfDay, addBusinessDays } from '../../../../packages/storage/src/lib/business-days';
import { getTouchpointDefinition } from '../../../../packages/storage/src/lib/protocol-graph';
import {
  getTcmProtocolRules,
  isTcmNoContactOutcome,
  isTcmProtocol,
  isTcmQualifyingChannel,
} from '../../../../packages/storage/src/lib/tcm';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import type {
  EscalationRules,
  InteractionChecklist,
  Patient,
  ProtocolTemplate,
  ScheduledProtocolTouchpoint,
} from '../../../../packages/storage/src/schema';

const logger = createLogger('tcm-documentation');

export interface TcmOutreachDocumentationMetadata {
  generator: 'deterministic_tcm_unsuccessful_outreach';
  generatedAt: string;
  dischargeDate: string | null;
  attemptTimestamp: string;
  attemptOutcome: 'no_answer' | 'busy' | 'failed' | 'voicemail';
  attemptNumber: number;
  qualifyingChannel: 'call' | 'sms';
  qualifyingAttemptThreshold: number;
  contactWindowBusinessDays: number;
  contactWindowDeadline: string | null;
  withinContactWindow: boolean;
  excludeFederalHolidays: boolean;
  numberDialed: string;
  hipaaSafeVoicemailLeft: boolean;
  scheduledTouchpointId: string;
  patientProtocolId: string;
  nextPlannedOutreach: {
    scheduledTouchpointId: string;
    channel: 'call' | 'sms';
    purpose: string;
    scheduledAt: string;
    status: string;
  } | null;
}

export interface TcmOutreachDocumentationResult {
  note: string;
  metadata: TcmOutreachDocumentationMetadata;
}

interface TcmOutreachDocumentationContext {
  patient: Patient;
  template: ProtocolTemplate;
  checklist: InteractionChecklist;
  scheduledTouchpoint: ScheduledProtocolTouchpoint;
  siblingTouchpoints: ScheduledProtocolTouchpoint[];
  executedAt: Date;
  outcome: 'no_answer' | 'busy' | 'failed' | 'voicemail';
}

export async function generateAndPersistTcmOutreachDocumentation(params: {
  patientProtocolId: string;
  scheduledTouchpointId: string;
  checklistId: string;
  executedAt: Date;
  outcome: 'no_answer' | 'busy' | 'failed' | 'voicemail';
}): Promise<TcmOutreachDocumentationResult> {
  const protocolData = await patientProtocolRepository.findWithTemplate(params.patientProtocolId);
  if (!protocolData) {
    throw new Error(`Patient protocol not found: ${params.patientProtocolId}`);
  }

  if (!isTcmProtocol((protocolData.template.escalationRules as EscalationRules | null) || null)) {
    throw new Error(`Patient protocol ${params.patientProtocolId} is not TCM-enabled`);
  }

  const checklist = await interactionChecklistRepository.findById(params.checklistId);
  if (!checklist) {
    throw new Error(`Interaction checklist not found: ${params.checklistId}`);
  }

  const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(
    params.patientProtocolId
  );
  const currentTouchpoint = touchpoints.find(
    (touchpoint) => touchpoint.id === params.scheduledTouchpointId
  );
  if (!currentTouchpoint) {
    throw new Error(`Scheduled touchpoint not found: ${params.scheduledTouchpointId}`);
  }

  const result = buildTcmOutreachDocumentation({
    patient: protocolData.patient,
    template: protocolData.template,
    checklist,
    scheduledTouchpoint: currentTouchpoint,
    siblingTouchpoints: touchpoints,
    executedAt: params.executedAt,
    outcome: params.outcome,
  });

  await interactionChecklistRepository.saveCareManagementNote(params.checklistId, result.note);
  await patientProtocolRepository.mergeTouchpointResult(params.scheduledTouchpointId, {
    tcmDocumentation: result.metadata,
  });

  logger.info('Persisted deterministic TCM outreach documentation', {
    patientProtocolId: params.patientProtocolId,
    scheduledTouchpointId: params.scheduledTouchpointId,
    checklistId: params.checklistId,
    outcome: params.outcome,
    attemptNumber: result.metadata.attemptNumber,
  });

  return result;
}

export function canGenerateTcmOutreachDocumentation(params: {
  template: ProtocolTemplate;
  outcome?: string | null;
  status?: string | null;
}): boolean {
  return (
    params.status === 'completed' &&
    isTcmProtocol((params.template.escalationRules as EscalationRules | null) || null) &&
    isTcmNoContactOutcome(params.outcome)
  );
}

export function buildTcmOutreachDocumentation(
  context: TcmOutreachDocumentationContext
): TcmOutreachDocumentationResult {
  const tcmRules = getTcmProtocolRules(
    (context.template.escalationRules as EscalationRules | null) || null
  );
  if (!tcmRules) {
    throw new Error(`Template ${context.template.id} is not TCM-enabled`);
  }

  if (!isTcmNoContactOutcome(context.outcome)) {
    throw new Error(`Outcome ${context.outcome} is not a TCM no-contact outcome`);
  }

  const definition = getTouchpointDefinition(context.scheduledTouchpoint);
  if (!isTcmQualifyingChannel(definition.channel, tcmRules)) {
    throw new Error(
      `Touchpoint ${context.scheduledTouchpoint.id} is not on a qualifying TCM channel`
    );
  }

  const qualifyingAttempts = context.siblingTouchpoints
    .filter((touchpoint) => {
      const siblingDefinition = getTouchpointDefinition(touchpoint);
      return (
        isTcmQualifyingChannel(siblingDefinition.channel, tcmRules) &&
        touchpoint.status === 'completed' &&
        !!touchpoint.executedAt &&
        touchpoint.executedAt.getTime() <= context.executedAt.getTime()
      );
    })
    .sort((left, right) => {
      if (!left.executedAt || !right.executedAt) {
        return left.scheduledAt.getTime() - right.scheduledAt.getTime();
      }
      if (left.executedAt.getTime() !== right.executedAt.getTime()) {
        return left.executedAt.getTime() - right.executedAt.getTime();
      }
      return left.scheduledAt.getTime() - right.scheduledAt.getTime();
    });

  const attemptNumber = Math.max(
    1,
    qualifyingAttempts.findIndex((touchpoint) => touchpoint.id === context.scheduledTouchpoint.id) +
      1
  );

  const contactWindowDeadline = context.patient.dischargeDate
    ? endOfDay(
        addBusinessDays(
          new Date(context.patient.dischargeDate),
          tcmRules.contactWindowBusinessDays,
          {
            excludeFederalHolidays: tcmRules.excludeFederalHolidays,
          }
        )
      )
    : null;

  const withinContactWindow = contactWindowDeadline
    ? context.executedAt.getTime() <= contactWindowDeadline.getTime()
    : false;

  const nextPlannedOutreach = context.siblingTouchpoints
    .filter(
      (touchpoint) =>
        touchpoint.id !== context.scheduledTouchpoint.id &&
        touchpoint.status === 'pending' &&
        touchpoint.scheduledAt.getTime() >= context.scheduledTouchpoint.scheduledAt.getTime()
    )
    .sort((left, right) => left.scheduledAt.getTime() - right.scheduledAt.getTime())[0];

  const nextDefinition = nextPlannedOutreach ? getTouchpointDefinition(nextPlannedOutreach) : null;
  const metadata: TcmOutreachDocumentationMetadata = {
    generator: 'deterministic_tcm_unsuccessful_outreach',
    generatedAt: new Date().toISOString(),
    dischargeDate: context.patient.dischargeDate
      ? new Date(context.patient.dischargeDate).toISOString()
      : null,
    attemptTimestamp: context.executedAt.toISOString(),
    attemptOutcome: context.outcome,
    attemptNumber,
    qualifyingChannel: definition.channel,
    qualifyingAttemptThreshold: tcmRules.qualifyingAttemptThreshold,
    contactWindowBusinessDays: tcmRules.contactWindowBusinessDays,
    contactWindowDeadline: contactWindowDeadline?.toISOString() || null,
    withinContactWindow,
    excludeFederalHolidays: tcmRules.excludeFederalHolidays,
    numberDialed: context.patient.phone,
    hipaaSafeVoicemailLeft: context.outcome === 'voicemail',
    scheduledTouchpointId: context.scheduledTouchpoint.id,
    patientProtocolId: context.checklist.patientProtocolId || '',
    nextPlannedOutreach:
      nextPlannedOutreach && nextDefinition
        ? {
            scheduledTouchpointId: nextPlannedOutreach.id,
            channel: nextDefinition.channel,
            purpose: nextDefinition.purpose,
            scheduledAt: nextPlannedOutreach.scheduledAt.toISOString(),
            status: nextPlannedOutreach.status,
          }
        : null,
  };

  const note = [
    'Transitional Care Management Outreach Attempt',
    '',
    `Patient: ${formatPatientName(context.patient)}`,
    `MRN: ${context.patient.mrn || 'Not available'}`,
    `Discharge Date: ${context.patient.dischargeDate ? formatDateTime(new Date(context.patient.dischargeDate), false) : 'Not available in patient record'}`,
    `Attempt Timestamp: ${formatDateTime(context.executedAt)}`,
    'Channel: Telephone',
    `Number Dialed: ${context.patient.phone}`,
    `Result: ${describeOutcome(context.outcome)}`,
    `Qualifying TCM Phone Attempt #: ${attemptNumber}`,
    `Within ${tcmRules.contactWindowBusinessDays}-Business-Day Interactive Contact Window: ${withinContactWindow ? 'Yes' : 'No'}`,
    `HIPAA-Safe Voicemail Left: ${metadata.hipaaSafeVoicemailLeft ? 'Yes' : 'No'}`,
    '',
    'Documentation:',
    '- Separate telephone outreach attempt completed for TCM follow-up.',
    `- Contact outcome recorded as ${describeOutcome(context.outcome).toLowerCase()}.`,
    `- This workflow counts phone outreach only; SMS outreach remains supplemental and is not counted as a qualifying TCM attempt.`,
    metadata.nextPlannedOutreach
      ? `- Next planned outreach: ${describeTouchpoint(metadata.nextPlannedOutreach)}.`
      : '- Next planned outreach: No additional outreach is currently scheduled in this protocol.',
    '',
    'Compliance Note:',
    '- This note documents an unsuccessful outreach attempt only.',
    '- Timely face-to-face visit, medication reconciliation, medical decision making, and billing eligibility for CPT 99495/99496 remain separate requirements and are not asserted by this note.',
  ].join('\n');

  return { note, metadata };
}

function describeOutcome(outcome: 'no_answer' | 'busy' | 'failed' | 'voicemail'): string {
  switch (outcome) {
    case 'busy':
      return 'Busy';
    case 'failed':
      return 'Call failed';
    case 'voicemail':
      return 'Voicemail reached';
    case 'no_answer':
    default:
      return 'No answer';
  }
}

function describeTouchpoint(
  nextPlannedOutreach: NonNullable<TcmOutreachDocumentationMetadata['nextPlannedOutreach']>
): string {
  return `${nextPlannedOutreach.channel.toUpperCase()} ${nextPlannedOutreach.purpose} scheduled ${formatDateTime(new Date(nextPlannedOutreach.scheduledAt))}`;
}

function formatPatientName(patient: Patient): string {
  const name = [patient.firstName, patient.lastName].filter(Boolean).join(' ').trim();
  return name || 'Unknown';
}

function formatDateTime(input: Date, includeTime: boolean = true): string {
  return input.toLocaleString(
    'en-US',
    includeTime
      ? {
          month: '2-digit',
          day: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }
      : {
          month: '2-digit',
          day: '2-digit',
          year: 'numeric',
        }
  );
}
