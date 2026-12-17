/**
 * Clinic-call voice bridge (Consumer Heather, Wave 5): Heather calling a CLINIC
 * on a user's behalf.
 *
 * The shared office-call bridge core lives in ws/office-call-bridge.ts; this
 * file only says which rail this is: keyed by the approved agent_actions row
 * (status 'executing'), instructions from the row's brief, transcript merged
 * into the row's output, outcome recorded through report_call_outcome →
 * handleClinicCallOutcome(). Mounted at /ws/clinic-call only when
 * FEATURE_CONSUMER_AGENT is on.
 */

import { agentActionRepository } from '../../../../packages/storage/src/repositories/agent-goal-repository';
import { buildClinicCallInstructions, type ClinicCallBrief } from '../../../../packages/triage/src/clinic-call-prompts';
import { patientIdentifierDigits } from '../../../../packages/triage/src/office-line/keys';
import { handleClinicCallOutcome } from '../lib/consumer-clinic-call';
import { OfficeCallRealtimeServer, type OfficeCallRail } from './office-call-bridge';

/** The consumer rail's attempt cap (CLINIC_CALL_MAX_ATTEMPTS in lib/consumer-clinic-call.ts). */
const MAX_ATTEMPTS = 3;

export const clinicCallRail: OfficeCallRail = {
  rail: 'clinic',
  loggerName: 'clinic-call-ws',
  label: 'Clinic',
  idParam: 'actionId',
  missingIdReason: 'no_action_id',
  missingBriefMessage: 'Clinic call: no executing action/brief for stream',
  flag: 'FEATURE_CONSUMER_AGENT',
  usageFeature: 'clinic_call_voice',
  heardLabel: 'CLINIC',
  outcomeHandlerName: 'handleClinicCallOutcome',
  async loadBrief(actionId, opts) {
    const action = await agentActionRepository.findById(actionId);
    if (!action || action.status !== 'executing') return null;
    const input = (action.input ?? {}) as Record<string, unknown>;
    const brief = input.brief as ClinicCallBrief | undefined;
    if (!brief) return null;
    return {
      instructions: buildClinicCallInstructions(brief, { officeNav: opts.officeNav }),
      brief: brief as unknown as Record<string, unknown>,
      patientId: null,
      logFields: { clinic: brief.clinicName, mode: brief.mode },
      lineContext: opts.withLineContext
        ? {
            goal: 'booking',
            extension: brief.dialExtension ?? null,
            identifiers: patientIdentifierDigits({ dateOfBirth: brief.userDob ?? null, phone: brief.userPhoneForCallback ?? null }),
            attempt: Number(input.attempts ?? 1) || 1,
            maxAttempts: MAX_ATTEMPTS,
            orgName: brief.callerOrgName ?? null,
          }
        : undefined,
    };
  },
  async persistTranscript(actionId, transcript) {
    await agentActionRepository.mergeOutput(actionId, { transcript });
  },
  handleOutcome: (actionId, outcome, opts) => handleClinicCallOutcome(actionId, outcome, opts),
};

export class ClinicCallRealtimeServer extends OfficeCallRealtimeServer {
  constructor() {
    super(clinicCallRail);
  }
}
