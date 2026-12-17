/**
 * The ED phone call's tool list (ED pilot program 2026-10-16, R3 P2-9, P2-10,
 * P2-11, R3 duplicate item 1), behind ED_SAFETY_OPS. A tool schema is prompt
 * surface: about a third of every voice prompt.
 *
 * Removed, ED calls only (never HF, never wound care), after checking that no
 * ED stage text or handler expects them:
 *  - every ED call: select_motivational_strategy, build_motivational_question
 *    (HF coaching; no ED block names them), schedule_patient_message (HF
 *    weigh-in and med reminders; ED texts are protocol touchpoints);
 *  - the in-ED session: create_scheduled_appointment (the session books
 *    nothing, P2-10), get_patient_memory_topic (Day 0: no earlier call to
 *    remember), verify_patient_identity (identity was confirmed in person;
 *    realtime already drops it when no gate runs);
 *  - the in-ED intro: verify_patient_identity (same reason).
 * Kept on purpose: resolve_escalation (the open-escalations block names it on
 * any call), get_patient_memory_topic at home (Day 2 and Day 7 can need what
 * was said before), set_next_call_time (L25 in the ED settles the next call).
 *
 * Description swaps (HF wording that does not fit an ED call):
 *  - create_escalation: no "medications, appointments, fluids"; once Heather
 *    has sent them to the emergency department now or to 9-1-1 the call has
 *    done its job (P1-15).
 *  - log_medication_adherence: no "HF dose", no "never tell the patient to call
 *    the pharmacy", ED medicine examples; an as-needed medicine they decline is
 *    not a missed dose.
 *  - get_patient_context: no "HF type, NYHA class, LVEF".
 *  - log_symptom_report: names only the escalation tool this call has.
 *  - end_conversation (in-ED, P2-11): patient_confirmed_calling_911 means a
 *    nurse or doctor is with them or on the way.
 * Enum trims (R3 final F-30): mark_checklist_topic without weight and
 * fluids_salt (pre-resolved not_applicable on ED calls), get_patient_memory_topic
 * without weight. The create_escalation promptType enum is NOT trimmed: on an
 * ED call the escalation listener (full catalog) and the transcript fallback
 * can record any type, including the HF ones, so a trimmed enum would change
 * what an ED escalation can record (owed to the lead).
 * Switch off: the list is returned unchanged (byte-identical).
 */
import { isEdSafetyOpsEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';

export type EdCallKind = 'at_home' | 'in_ed' | 'ed_intro';

export interface RealtimeToolLike {
  type?: 'function';
  name: string;
  description?: string;
  parameters?: unknown;
}

export const ED_TOOLS_NEVER_USED: ReadonlySet<string> = new Set([
  'select_motivational_strategy',
  'build_motivational_question',
  'schedule_patient_message',
]);
export const ED_TOOLS_NOT_IN_ED: ReadonlySet<string> = new Set([
  'create_scheduled_appointment',
  'get_patient_memory_topic',
  'verify_patient_identity',
]);
export const ED_TOOLS_NOT_ON_INTRO: ReadonlySet<string> = new Set(['verify_patient_identity']);

const CREATE_ESCALATION_CORE =
  'Create an urgent or emergency alert for the care team after the patient reports a concerning issue that meets escalation criteria. First consider every finding in the current statement and choose the highest applicable severity. For one clinical episode, create one alert and include lower-severity findings as associated evidence. Call without first claiming or promising an alert. Read the result: only created or duplicate_existing confirms the concern is recorded. Acknowledge that outcome once, then use returned guidance for one focused follow-up. On error, say follow-up is needed without claiming anyone was alerted.';
const CREATE_ESCALATION_AT_HOME = `${CREATE_ESCALATION_CORE} Once you have told them to go to the emergency department now, or to call 9-1-1, the call has done its job: the safety check, then goodbye, never back to the agenda. Any other urgent alert does not end the check-in: go back to the next unfinished topic.`;
const CREATE_ESCALATION_IN_ED = `${CREATE_ESCALATION_CORE} In the emergency department an urgent alert does not end the session: go back to the next unfinished part of it.`;

const LOG_MEDICATION_ADHERENCE_ED =
  'Silently record medication taken or missed only after the patient clearly confirms a medication and whether it was taken. Do not infer a miss from general forgetfulness or uncertainty; clarify what happened first. Do not narrate the write. A confirmed missed dose of a medicine their papers say to take (for example an antibiotic), possible double-dosing, running out, or stopping warrants the appropriate medication safety escalation. An as-needed medicine they do not want or need is not a missed dose. If the medicine was NOT picked up or started because of an access barrier, pass taken=false WITH notTakenReason (denied_by_insurance | prior_auth_required | cost | transportation | pharmacy_stockout | other) and a short reasonDetail; if they are running low, pass needsRefill=true. Either raises the care-team refill task for you: do not add a separate create_escalation for the same medicine. On a later call, when they confirm a requested refill arrived, pass refillReceived=true to close the loop.';
const MEDICATION_NAME_ED = 'Name of the medication as the patient or their papers say it (e.g., "cephalexin", "ibuprofen").';

const PATIENT_CONTEXT_FIELD_ED =
  'Which section of the patient context to retrieve. "medications" returns the medication list. "history" returns the medical history narrative. "memories" returns recent patient-reported changes. "discharge_instructions" returns the discharge instructions. "clinical_profile" returns the clinical profile on file. "social_determinants" returns housing, transportation, food security, financial strain, social support, and health literacy. "full_profile" returns the complete patient profile.';

const CONFIRMED_911_IN_ED =
  'Set true ONLY during an emergency, once the patient has said a nurse or doctor is with them or on the way (they are in the emergency department), or that they are hanging up to call nine-one-one. Otherwise omit.';

function withProperty(parameters: unknown, property: string, description: string): unknown {
  if (!parameters || typeof parameters !== 'object') return parameters;
  const p = parameters as { properties?: Record<string, Record<string, unknown>> };
  if (!p.properties?.[property]) return parameters;
  return { ...p, properties: { ...p.properties, [property]: { ...p.properties[property], description } } };
}

/**
 * R3 final F-30: HF-only enum values an ED call never uses. Topics only, never
 * an escalation type: the create_escalation enum is kept whole on ED calls
 * because the listener and the transcript fallback can record any type there
 * (see the header).
 */
export const ED_CHECKLIST_TOPICS_NOT_ON_ED: readonly string[] = ['weight', 'fluids_salt'];
export const ED_MEMORY_TOPICS_NOT_ON_ED: readonly string[] = ['weight'];

function withEnumWithout(parameters: unknown, property: string, removed: readonly string[]): unknown {
  if (!parameters || typeof parameters !== 'object') return parameters;
  const p = parameters as { properties?: Record<string, Record<string, unknown>> };
  const prop = p.properties?.[property];
  const values = prop?.enum;
  if (!prop || !Array.isArray(values)) return parameters;
  return {
    ...p,
    properties: { ...p.properties, [property]: { ...prop, enum: values.filter((v) => !removed.includes(String(v))) } },
  };
}

function logSymptomReportDescription(escalationTool: string): string {
  return `Record a symptom the patient reports on this call that does NOT meet escalation criteria (stable, mild, improving, or resolved). Call it silently. If the symptom is concerning, worsening, or an emergency sign, use ${escalationTool} instead.`;
}

/** The ED call's tools with the removals and swaps above; unchanged when the switch is off. */
export function edToolSurface<T extends RealtimeToolLike>(tools: T[], kind: EdCallKind): T[] {
  if (!isEdSafetyOpsEnabled()) return tools;
  const names = new Set(tools.map((t) => t.name));
  const escalationTool = names.has('create_escalation') ? 'create_escalation' : names.has('triage_escalation') ? 'triage_escalation' : null;
  return tools
    .filter((tool) => {
      if (ED_TOOLS_NEVER_USED.has(tool.name)) return false;
      if (kind === 'in_ed' && ED_TOOLS_NOT_IN_ED.has(tool.name)) return false;
      if (kind === 'ed_intro' && ED_TOOLS_NOT_ON_INTRO.has(tool.name)) return false;
      return true;
    })
    .map((tool) => {
      switch (tool.name) {
        case 'create_escalation':
          return { ...tool, description: kind === 'in_ed' ? CREATE_ESCALATION_IN_ED : CREATE_ESCALATION_AT_HOME };
        case 'log_medication_adherence':
          return {
            ...tool,
            description: LOG_MEDICATION_ADHERENCE_ED,
            parameters: withProperty(tool.parameters, 'medicationName', MEDICATION_NAME_ED),
          };
        case 'query_patient_education':
          // Nov 4, 2026: tools are silent on ED calls ("let me check" filler).
          return typeof tool.description === 'string'
            ? { ...tool, description: tool.description.replace(/A short spoken preamble is okay;\s*summarize/i, 'Summarize') }
            : tool;
        case 'get_patient_context':
          return { ...tool, parameters: withProperty(tool.parameters, 'field', PATIENT_CONTEXT_FIELD_ED) };
        case 'log_symptom_report':
          return escalationTool ? { ...tool, description: logSymptomReportDescription(escalationTool) } : tool;
        case 'mark_checklist_topic':
          // R3 final F-30: weight and fluids_salt are pre-resolved not_applicable on ED calls (ed-call-agenda.ts).
          return { ...tool, parameters: withEnumWithout(tool.parameters, 'topic', ED_CHECKLIST_TOPICS_NOT_ON_ED) };
        case 'get_patient_memory_topic':
          // R3 final F-30: no ED call has a weight topic. "diet" stays (ED diet and fluid instructions).
          return { ...tool, parameters: withEnumWithout(tool.parameters, 'topic', ED_MEMORY_TOPICS_NOT_ON_ED) };
        case 'end_conversation':
          return kind === 'in_ed'
            ? { ...tool, parameters: withProperty(tool.parameters, 'patient_confirmed_calling_911', CONFIRMED_911_IN_ED) }
            : tool;
        default:
          return tool;
      }
    });
}
