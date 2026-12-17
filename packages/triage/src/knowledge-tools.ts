/**
 * Clinical Knowledge Tools
 * Tools for retrieving clinical guidelines and knowledge
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions';

/**
 * Get OpenAI function definition for querying patient-safe education
 */
export function getPatientEducationTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'query_patient_education',
      description:
        'Search a patient-safe education library for high-level heart failure, medication, monitoring, procedure, and care-navigation guidance. Tool latency: ~0.5-1.5s; the model should emit a brief preamble (e.g. "let me check that for you") before invoking it so the patient does not hear silence.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'The patient-facing question to answer with safe education or care-navigation guidance'
          }
        },
        required: ['query']
      }
    }
  };
}

/**
 * Get OpenAI function definition for querying clinical knowledge
 */
export function getClinicalKnowledgeTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'query_clinical_knowledge',
      description:
        'Search the clinical and Medicare coverage knowledge base for answers to medical, care-management, or Medicare Part B coverage questions. Tool latency: ~1-2s; the model should emit a short preamble before calling so the conversation stays warm.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'The specific clinical, care-management, or Medicare coverage question to search for'
          }
        },
        required: ['query']
      }
    }
  };
}
