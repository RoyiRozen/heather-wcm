/**
 * Which of Heather's tools she is offered by text (2026-10-14).
 *
 * The SMS webhook used to hand the model the whole call tool list and answer
 * any tool it had no branch for with "Done.". Thirteen tools fell through that
 * way, so Heather would tell a texter a symptom was recorded or a message was
 * scheduled when nothing was saved. The text list is now an allowlist, the
 * same pattern public chat uses (lib/public-chat-tools.ts):
 *
 * - SMS_HANDLED_TOOLS: the webhook runs these, with the same handlers the
 *   calls use. Offered by text.
 * - SMS_CALL_ONLY_TOOLS: these only mean something on a live call (hang up,
 *   identity gate, transfer, the call's own agenda, the Call 0 setup, the
 *   end-of-call summary), or have no handler anywhere. Never offered by text.
 * - SMS_FLAG_GATED_TOOLS: handled, but a call offers them only behind a flag,
 *   so a text does too.
 *
 * Every tool in getPatientFacingAITools() must be in exactly one of the first
 * two sets (sms-tools.test.ts), so a new call tool cannot slip into texts as a
 * silent "Done." again. Tools the webhook appends itself (ED knowledge bank,
 * teach-back, care loops) are handled there and are not filtered here.
 */

import { isFeatureEnabled, type FeatureFlag } from './feature-flags';

export const SMS_HANDLED_TOOLS: ReadonlySet<string> = new Set([
  'create_escalation',
  'triage_escalation',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
  'query_patient_education',
  'lookup_medicine',
  'get_patient_context',
  'get_patient_memory_topic',
  'create_scheduled_appointment',
  'update_appointment',
  'record_followup_appointment_status',
  'record_appointment_availability',
  'schedule_patient_message',
  'set_next_call_time',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'select_motivational_strategy',
  'build_motivational_question',
]);

export const SMS_CALL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'end_conversation',
  'verify_patient_identity',
  'record_third_party_permission',
  'reroute_call',
  'mark_checklist_topic',
  'send_care_team_summary',
  'record_contact_preferences',
  // No handler on any channel: the pure evaluator's result is never stored.
  'log_fluid_intake',
]);

/** Same flags voice-phase-config.ts checks before a call offers these. */
export const SMS_FLAG_GATED_TOOLS: Readonly<Record<string, FeatureFlag>> = {
  record_appointment_availability: 'FEATURE_COORDINATOR_BOOKING',
  update_appointment: 'FEATURE_APPT_CONFIRM',
};

/** The tools a text conversation is offered, from the global patient list. */
export function smsTools<T extends { function: { name: string } }>(
  tools: T[],
  isEnabled: (flag: FeatureFlag) => boolean = isFeatureEnabled
): T[] {
  return tools.filter((tool) => {
    const name = tool.function.name;
    if (!SMS_HANDLED_TOOLS.has(name)) return false;
    const flag = SMS_FLAG_GATED_TOOLS[name];
    return flag ? isEnabled(flag) : true;
  });
}

/** The tool result for a name the webhook has no branch for. Never "Done.". */
export function smsToolNotAvailableResult(name: string): string {
  return JSON.stringify({
    error: 'not_available_by_text',
    tool: name,
    message:
      'This action is not available in a text conversation and nothing was recorded. Do not tell the patient it was done.',
  });
}
