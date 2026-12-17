import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { OpenAIClient } from '../../../../packages/models/src/openai-client';
import type { PatientContext } from '../../../../packages/models/src/prompt-builder';
import { retrievePatientEducation } from '../../../../packages/models/src/patient-education';
import {
  getPatientFacingAITools,
  processEscalationToolCall,
  processMedicationAdherenceToolCall,
  processWeightLogToolCall,
} from '../../../../packages/triage/src/escalation-detector';
import {
  getRecommendedTechniqueForStage,
  getStageCategoryBlock,
  getTechniqueCategoryBlock,
} from '../../../../packages/triage/src/mi-scripts';
import { getPatientMemoryTopicToolResult } from '../../../../packages/triage/src/patient-memory-v2';
import {
  buildPatientRagContext,
  buildPublicChatKnowledgeQuery,
} from './chat-knowledge';
import { resolvePatientContextField } from './patient-context-resolver';

interface PublicChatTurnMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface PublicChatToolRuntime {
  patientId?: string;
  transcriptId?: string;
  patientContext?: PatientContext;
  isAuthenticatedOwner: boolean;
}

interface PublicChatToolExecutionResult {
  result: string;
  action?: string;
  usedKnowledge?: boolean;
}

export interface PublicChatToolTurnResult {
  response: string;
  aiActions: string[];
  toolNames: string[];
  usedKnowledge: boolean;
}

const ALWAYS_AVAILABLE_TOOL_NAMES = new Set([
  'query_patient_education',
  'get_patient_context',
  'get_patient_memory_topic',
  'select_motivational_strategy',
  'build_motivational_question',
]);

/**
 * Tools that create or modify persistent clinical records. These MUST only be
 * exposed when the caller is (a) authenticated and (b) authorized for the
 * attached patient. Previously we only checked `patientId` presence, which
 * meant any anonymous visitor that guessed a patient UUID could create fake
 * escalations, fake medication-adherence logs, fake weights, and poison the
 * patient memory store with prompt-injection content (C3).
 */
const PATIENT_WRITE_TOOL_NAMES = new Set([
  'create_escalation',
  'log_daily_weight',
  'log_medication_adherence',
]);

function getPublicChatTools(options: {
  patientId?: string;
  isAuthenticatedOwner: boolean;
}): ChatCompletionTool[] {
  return getPatientFacingAITools().filter((tool) => {
    const toolName = tool.function.name;
    if (ALWAYS_AVAILABLE_TOOL_NAMES.has(toolName)) {
      return true;
    }

    if (PATIENT_WRITE_TOOL_NAMES.has(toolName)) {
      return Boolean(options.patientId) && options.isAuthenticatedOwner;
    }

    return false;
  });
}

async function executePublicChatTool(
  toolName: string,
  toolArguments: string,
  runtime: PublicChatToolRuntime
): Promise<PublicChatToolExecutionResult> {
  const args = JSON.parse(toolArguments);
  const ragContext = buildPatientRagContext(runtime.patientContext);

  // Defense-in-depth (C3): even if getPublicChatTools() gates the tool list
  // correctly, we re-check here before doing any DB write. If the model
  // hallucinates a call to a write tool for an unauthenticated session, we
  // return a refusal string instead of executing.
  const isWriteTool = PATIENT_WRITE_TOOL_NAMES.has(toolName);
  if (isWriteTool && (!runtime.patientId || !runtime.isAuthenticatedOwner)) {
    return {
      result:
        'This action is only available when a clinician is signed in and attached to a patient record.',
    };
  }

  switch (toolName) {
    case 'create_escalation':
      return {
        result: await processEscalationToolCall(
          runtime.patientId!,
          runtime.transcriptId,
          toolArguments,
          'Escalation requested from public chat.',
          { raisedBy: 'public_chat' }
        ),
        action: 'Created escalation for clinical review',
      };
    case 'log_daily_weight': {
      const weightEvaluation = await processWeightLogToolCall(runtime.patientId!, toolArguments);
      return {
        result: weightEvaluation.message,
        action: 'Logged daily weight',
      };
    }
    case 'log_medication_adherence':
      return {
        result: await processMedicationAdherenceToolCall(runtime.patientId!, toolArguments),
        action: 'Logged medication adherence',
      };
    case 'query_patient_education': {
      const enrichedQuery = buildPublicChatKnowledgeQuery(args.query || '', runtime.patientContext);
      const knowledge = retrievePatientEducation(enrichedQuery, ragContext);
      return {
        result: knowledge || 'No directly relevant source content was found for this question.',
        action: 'Consulted patient education guidance',
        usedKnowledge: true,
      };
    }
    case 'get_patient_context': {
      const resolution = await resolvePatientContextField({
        field: args.field,
        patientId: runtime.patientId,
        cachedContext: runtime.patientContext,
        channel: 'text',
        includeRawCaseContextDocument: false,
      });
      return { result: resolution.result };
    }
    case 'get_patient_memory_topic':
      return {
        result: JSON.stringify(
          await getPatientMemoryTopicToolResult(
            runtime.patientId!,
            args.topic,
            args.includeHistory !== false
          )
        ),
      };
    case 'select_motivational_strategy':
      return {
        result: JSON.stringify({
          recommendedQuestionType: getRecommendedTechniqueForStage(args.stage || 'pre_contemplation'),
          exampleLanguageBlock: getStageCategoryBlock(
            args.stage || 'pre_contemplation',
            args.category || 'Symptoms'
          ),
          rationale:
            'Strategy chosen based on transtheoretical stage and topic. Use this block as example language to model your next response, not verbatim.',
        }),
        action: `Selected motivational strategy for ${args.category || 'Symptoms'}`,
      };
    case 'build_motivational_question':
      return {
        result: JSON.stringify({
          exampleLanguageBlock: getTechniqueCategoryBlock(
            args.questionType || 'open_ended_question',
            args.category || 'Symptoms'
          ),
          styleNotes:
            'Read these examples and then synthesize a new, brief, plain-language response in a similar MI style. Do NOT copy them verbatim.',
        }),
        action: `Retrieved motivational example language for ${args.category || 'Symptoms'}`,
      };
    default:
      return {
        result: JSON.stringify({ error: `Unsupported tool: ${toolName}` }),
      };
  }
}

export async function runPublicChatToolTurn(options: {
  openaiClient: OpenAIClient;
  messages: PublicChatTurnMessage[];
  patientId?: string;
  transcriptId?: string;
  patientContext?: PatientContext;
  /**
   * True iff the caller is authenticated AND authorized for `patientId`.
   * When false, all clinical-write tools are stripped from the tool list and
   * a defense-in-depth recheck in `executePublicChatTool` will refuse them
   * even if the model tries to invoke one.
   */
  isAuthenticatedOwner: boolean;
  temperature?: number;
  maxTokens?: number;
  maxToolIterations?: number;
}): Promise<PublicChatToolTurnResult> {
  const {
    openaiClient,
    messages,
    patientId,
    transcriptId,
    patientContext,
    isAuthenticatedOwner,
    temperature = 0.7,
    maxTokens = 500,
    maxToolIterations = 3,
  } = options;

  const availableTools = getPublicChatTools({ patientId, isAuthenticatedOwner });
  const conversation: any[] = [...messages];
  const aiActions: string[] = [];
  const toolNames: string[] = [];
  let usedKnowledge = false;

  for (let iteration = 0; iteration < maxToolIterations; iteration += 1) {
    const aiResult = await openaiClient.chat({
      feature: 'public_chat',
      messages: conversation,
      temperature,
      maxTokens,
      tools: availableTools,
      toolChoice: 'auto',
    });

    if (!aiResult.toolCalls || aiResult.toolCalls.length === 0) {
      const content = aiResult.message.content;
      return {
        response:
          typeof content === 'string' && content.trim()
            ? content
            : 'I understand. How else can I help you?',
        aiActions,
        toolNames,
        usedKnowledge,
      };
    }

    conversation.push({
      role: 'assistant',
      content: aiResult.message.content ?? null,
      tool_calls: aiResult.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        type: 'function' as const,
        function: {
          name: toolCall.function.name,
          arguments:
            typeof toolCall.function.arguments === 'string'
              ? toolCall.function.arguments
              : JSON.stringify(toolCall.function.arguments),
        },
      })),
    });

    for (const toolCall of aiResult.toolCalls) {
      const toolName = toolCall.function.name;
      const toolArguments =
        typeof toolCall.function.arguments === 'string'
          ? toolCall.function.arguments
          : JSON.stringify(toolCall.function.arguments);

      const execution = await executePublicChatTool(toolName, toolArguments, {
        patientId,
        transcriptId,
        patientContext,
        isAuthenticatedOwner,
      });

      toolNames.push(toolName);
      if (execution.action) {
        aiActions.push(execution.action);
      }
      if (execution.usedKnowledge) {
        usedKnowledge = true;
      }

      conversation.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: execution.result,
      });
    }
  }

  const fallbackResult = await openaiClient.chat({
    feature: 'public_chat',
    messages: conversation,
    temperature,
    maxTokens,
  });

  return {
    response:
      typeof fallbackResult.message.content === 'string' && fallbackResult.message.content.trim()
        ? fallbackResult.message.content
        : 'I understand. How else can I help you?',
    aiActions,
    toolNames,
    usedKnowledge,
  };
}
