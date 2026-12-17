/**
 * The two lane-only tools of a wound care call (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * Appended per call in voice-phase-config (the ED `edRealtimeTools` list),
 * never added to getPatientFacingAITools(), so every other tool list stays
 * byte-identical. A tool schema is prompt text.
 */
import { WOUND_ESCALATION_PROMPT_IDS } from '../../../../../packages/triage/src/wound-escalation-prompts';

export const RECORD_WOUND_CHECK_TOOL_NAME = 'record_wound_check';
export const RECORD_WOUND_SUPPLIES_TOOL_NAME = 'record_wound_supplies_status';

export const RECORD_WOUND_CHECK_TOOL = {
  type: 'function' as const,
  name: RECORD_WOUND_CHECK_TOOL_NAME,
  description:
    "Record the patient's answers to the wound check, in the order you asked them. Call it once the medicine question and the redness, swelling and pain questions are answered, and again after any follow-up question it asks for. The result tells you the outcome and exactly what to say next. Do not decide the outcome yourself.",
  parameters: {
    type: 'object' as const,
    properties: {
      medsTaken: { type: 'string' as const, enum: ['yes', 'some', 'no'] },
      antibioticStarted: { type: 'boolean' as const, description: 'Only when a new antibiotic is on their discharge list.' },
      newOrWorseRedness: { type: 'string' as const, enum: ['yes', 'no', 'unsure'], description: 'Compared with the discharge baseline on file.' },
      newOrWorseSwelling: { type: 'string' as const, enum: ['yes', 'no', 'unsure'], description: 'Compared with the discharge baseline on file.' },
      newOrWorsePain: { type: 'string' as const, enum: ['yes', 'no', 'unsure'], description: 'Compared with the discharge baseline on file.' },
      fever: { type: 'string' as const, enum: ['yes', 'no', 'unsure'], description: 'Only when redness, swelling and pain are all no.' },
      temperatureF: { type: 'number' as const, description: 'Only if they measured it.' },
      pusOrBadSmell: { type: 'string' as const, enum: ['yes', 'no', 'unsure'] },
      patientWords: { type: 'string' as const, description: 'Short verbatim quotes of their answers.' },
    },
    required: ['medsTaken', 'newOrWorseRedness', 'newOrWorseSwelling', 'newOrWorsePain', 'patientWords'],
    additionalProperties: false,
  },
};

export const WOUND_SUPPLIES_STATUSES = ['in_house', 'running_low', 'out', 'unknown'] as const;
export type WoundSuppliesStatus = (typeof WOUND_SUPPLIES_STATUSES)[number];

export const RECORD_WOUND_SUPPLIES_STATUS_TOOL = {
  type: 'function' as const,
  name: RECORD_WOUND_SUPPLIES_TOOL_NAME,
  description:
    'Record whether the patient has the dressing supplies they need at home, every time supplies come up. in_house = they have enough; running_low = they will run out within about three days; out = none left; unknown = they could not say. running_low or out opens a care-team task.',
  parameters: {
    type: 'object' as const,
    properties: {
      status: { type: 'string' as const, enum: [...WOUND_SUPPLIES_STATUSES] },
      items: { type: 'array' as const, items: { type: 'string' as const }, description: 'Which supplies, in their words, when known.' },
      patientWords: { type: 'string' as const, description: 'Their words.' },
    },
    required: ['status', 'patientWords'],
    additionalProperties: false,
  },
};

/**
 * create_escalation on a wound call: today's schema with the three lane-only
 * wound prompt types appended to the promptType enum. Nowhere else.
 */
export function withWoundEscalationEnum<T extends { name: string; parameters: unknown }>(tool: T): T {
  if (tool.name !== 'create_escalation') return tool;
  const parameters = tool.parameters as { properties?: Record<string, { enum?: unknown[] } & Record<string, unknown>> };
  const promptType = parameters?.properties?.promptType;
  if (!promptType || !Array.isArray(promptType.enum)) return tool;
  const extended = [...promptType.enum, ...WOUND_ESCALATION_PROMPT_IDS.filter((id) => !promptType.enum!.includes(id))];
  return {
    ...tool,
    parameters: {
      ...parameters,
      properties: { ...parameters.properties, promptType: { ...promptType, enum: extended } },
    },
  };
}
