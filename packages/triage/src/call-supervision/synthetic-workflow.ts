/**
 * The ONE workflow this change enables: a clearly labelled SYNTHETIC demo.
 *
 * No real workflow is enabled. Before one is, its definition must document the
 * trigger, required data, permitted actions and disclosures, the responsible
 * owner and coverage, a REVIEWED urgency policy, completion evidence,
 * acknowledgement and failure handling (validateWorkflowForEnablement refuses
 * any gap). This definition is not a clinical pathway: it is an administrative
 * records-request call to a fictional office, voiced by the existing
 * third-party "records" persona with a fictional brief, driven by fake
 * communication adapters (apps/api/src/lib/call-supervision/synthetic/). It
 * never dials, texts or reads production data.
 */
import type { RecordsCallBrief } from '../clinic-call-prompts';
import type { SupervisedWorkflowDefinition } from './types';

export const SYNTHETIC_WORKFLOW_KEY = 'synthetic_records_request';
export const SYNTHETIC_LABEL_PREFIX = 'SYNTHETIC';

export const SYNTHETIC_RECORDS_REQUEST_WORKFLOW: SupervisedWorkflowDefinition = {
  key: SYNTHETIC_WORKFLOW_KEY,
  version: 'v1',
  label: 'Synthetic demo: records request (not a real workflow)',
  synthetic: true,
  callKind: 'records',
  documentation: {
    trigger: 'Started by hand from the developer demo route or the simulation script. Never by a patient event, a schedule or a sweep.',
    requiredData: [
      'A fictional first name (the synthetic brief)',
      'A fictional office name and hospital label (the synthetic brief)',
      'A named case manager owner with an active membership in the organization',
    ],
    permittedActions: [
      'Ask the fictional office whether it has the discharge summary (the records persona goal)',
      'Ask the care manager one catalog question at a time',
      'Report the call outcome',
      'End the call',
    ],
    permittedDisclosures: [
      'The fictional first name and hospital label in the synthetic brief',
      'The exact relay sentence of the answer the care manager chose',
    ],
    responsibleOwner: 'The named case manager set on the synthetic session.',
    coverage: 'The named owner, or any case manager with an active membership in the organization. Questions are offered only inside COVERAGE_HOURS.',
    urgencyPolicy: { level: 'routine', reviewedBy: null, reviewedAt: null },
    completionEvidence: [
      'The phone lifecycle from telephony status (fake adapter here)',
      "Heather's report_call_outcome, labelled as hers",
      'The other party turns before that report (transcript position range)',
      'Each relayed answer with the Heather turn that relayed it',
    ],
    acknowledgement: 'The next owner acknowledges the handoff on the patient profile; only a person closes it.',
    failureHandling: [
      'No answer in time: Heather says the fixed fallback line; the question is routed to the owner as a pending item',
      'Questions unavailable (outside coverage, recovery not running): the fallback line at once, routed to the owner',
      'Dropped or unconfirmed call: shown as not confirmed, never as ended; routed to the owner',
      'End Call: further actions refused, pending questions cancelled and routed, hang-up confirmed by telephony status',
    ],
  },
  questions: [
    {
      type: 'callback_window',
      label: 'Callback window',
      promptForCareManager: 'The office asked when someone can take a callback. Which time should Heather give them?',
      whenToAsk: 'the office asks when someone can take a callback',
      options: [
        { key: 'weekday_morning', label: 'Weekday mornings', relay: 'A weekday morning works best for a callback.' },
        { key: 'weekday_afternoon', label: 'Weekday afternoons', relay: 'A weekday afternoon works best for a callback.' },
        { key: 'either', label: 'Either is fine', relay: 'Any weekday time works for a callback.' },
      ],
    },
    {
      type: 'send_method',
      label: 'How to send the records',
      promptForCareManager: 'The office asked how to send the records. Which method should Heather give them?',
      whenToAsk: 'the office asks how the records should be sent',
      options: [
        { key: 'fax', label: 'By fax', relay: 'Please send it by fax.' },
        { key: 'portal', label: 'Through the portal', relay: 'Please send it through the patient portal.' },
      ],
    },
  ],
  wait: { policy: 'hold_with_explanation', defaultWaitSeconds: 90, maxQuestionsPerCall: 3 },
  lines: {
    hold: 'Let me check that with the care manager. One moment, please.',
    stillChecking: "I'm still checking on that, thank you for waiting.",
    fallback: "I don't have that information right now. I'll pass your question along.",
  },
  coverage: { policy: 'named_owner_or_org_case_managers', hours: 'coverage_hours' },
  recording: 'synthetic_no_audio',
};

/** The fictional brief the synthetic call is voiced from (records persona, first name only). */
export function buildSyntheticRecordsBrief(currentDateLabel?: string): RecordsCallBrief {
  return {
    callKind: 'records',
    userFirstName: 'Demo',
    officeName: 'Synthetic Records Office (demo)',
    facilityLabel: 'Synthetic General Hospital (demo)',
    dischargeDateLabel: null,
    userPhoneForCallback: null,
    maxHoldMinutes: 6,
    ...(currentDateLabel ? { currentDateLabel } : {}),
  };
}
