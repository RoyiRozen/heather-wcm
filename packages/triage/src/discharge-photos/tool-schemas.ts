/**
 * FEATURE_DISCHARGE_PHOTOS: the two tools Heather gets for patient-sent
 * discharge papers (plan 3.9).
 *
 * A tool schema is prompt surface, so these are NEVER in
 * getPatientFacingAITools() or any shared name set: each per-patient call site
 * appends them at the END of its list when the patient is on the lane, the way
 * the care-loop tools ride along. Every other tool list stays byte-identical.
 */
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { FactSection } from '../../../storage/src/schema';
import { PHOTO_TOPICS, type ToolSection } from './types';

export const GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME = 'get_discharge_photo_facts';
export const REQUEST_DISCHARGE_PHOTO_TOOL_NAME = 'request_discharge_photo';
export const DISCHARGE_PHOTO_TOOL_NAMES: ReadonlySet<string> = new Set([
  GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME,
  REQUEST_DISCHARGE_PHOTO_TOOL_NAME,
]);

export const TOOL_SECTIONS: readonly ToolSection[] = ['medications', 'follow_up', 'warning_signs', 'instructions', 'overview'];

/** Which fact sections each tool section reads. `overview` reports counts plus hospital and discharge date. */
export const TOOL_SECTION_TO_FACT_SECTIONS: Readonly<Record<ToolSection, readonly FactSection[]>> = {
  medications: ['medication'],
  follow_up: ['follow_up'],
  warning_signs: ['warning_sign'],
  instructions: ['instruction', 'restriction', 'diagnosis', 'allergy'],
  overview: ['hospital', 'discharge_date'],
};

export const PATIENT_RESPONSES = ['will_send', 'no_papers', 'not_now'] as const;
export type PatientResponse = (typeof PATIENT_RESPONSES)[number];

export function getDischargePhotoChatTools(): ChatCompletionTool[] {
  return [
    {
      type: 'function',
      function: {
        name: GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME,
        description:
          'Look up what the discharge papers the patient texted you say. Use it before you answer a question about their medicines, follow-up visits, warning signs, activity, diet, bathing or wound care when the answer is not already in their record. It returns only what the pages say.',
        parameters: {
          type: 'object',
          properties: {
            section: { type: 'string', enum: [...TOOL_SECTIONS] },
            question: { type: 'string', description: "The patient's question in a few words. No names or numbers." },
          },
          required: ['section'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: REQUEST_DISCHARGE_PHOTO_TOOL_NAME,
        description:
          'Use when you invite the patient to send a photo of their discharge papers, when they say they will send one, or when they offer to. It records the request so the photo is matched to their question. On a phone call it also texts them a message they can reply to with the photos. If they say they do not have their papers, call it with patientResponse "no_papers".',
        parameters: {
          type: 'object',
          properties: {
            patientResponse: { type: 'string', enum: [...PATIENT_RESPONSES] },
            topic: { type: 'string', enum: [...PHOTO_TOPICS] },
            question: { type: 'string', description: 'Their question in a few words. No names or numbers.' },
          },
          required: ['patientResponse'],
          additionalProperties: false,
        },
      },
    },
  ];
}

/** Realtime (voice) shape of the same two tools, mapped like care-loop-tools.ts. */
export function getDischargePhotoRealtimeTools(): Array<{
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> {
  return getDischargePhotoChatTools().map((tool) => ({
    type: 'function' as const,
    name: tool.function.name,
    description: tool.function.description ?? '',
    parameters: (tool.function.parameters ?? {}) as Record<string, unknown>,
  }));
}
