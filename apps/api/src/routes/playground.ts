/**
 * Playground HTTP Fallback Routes
 * Provides HTTP-based chat for when WebSocket is unavailable
 * Saves all conversations to transcripts table
 */

import { randomUUID } from 'crypto';
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { createOpenAIClient, OpenAIClient } from '../../../../packages/models/src/openai-client';
import { retrievePatientEducation } from '../../../../packages/models/src/patient-education';
import { enforcePatientResponseGuardrails } from '../../../../packages/models/src/patient-response-guardrails';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import {
  getPatientFacingAITools,
  processEscalationToolCall,
  processWeightLogToolCall,
  processMedicationAdherenceToolCall,
    processCareTeamSummaryToolCall,
} from '../../../../packages/triage/src/escalation-detector';
import {
  getPlaygroundVoiceRealtimeTools,
  getPlaygroundVoiceSystemPrompt,
  isSimplePlaygroundRealtimeProfile,
  normalizePlaygroundVoiceAgentProfile,
  type PlaygroundVoiceAgentProfile,
} from '../lib/playground-voice-profile';
import { resolvePatientContextField } from '../lib/patient-context-resolver';
import { filterToolsForPatientLane } from '../../../../packages/triage/src/coverage-status-tool';
import {
  buildPatientMemoryAgenda,
  getPatientMemoryTopicToolResult,
} from '../../../../packages/triage/src/patient-memory-v2';
import {
  LANGUAGE_STYLE_RULES_EN,
  LANGUAGE_STYLE_RULES_ES,
} from '../../../../packages/models/src/language-guidelines';
import { requireAuth } from '../middleware/auth';
import { beginSmsSymptomCheck } from '../lib/symptom-check/sms';
import { isFeatureEnabled } from '../lib/feature-flags';
import { CHECK_SYMPTOM_TOOL_NAME } from '../../../../packages/triage/src/symptom-check/tool';
import { generateCareManagementNote } from '../llm/care-documentation';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import { fetchHfProfile, extractHfProfileContext, fetchPatientMedications, mergePatientMedications } from '../lib/hf-profile-context';

const logger = createLogger('playground-api');
const router = express.Router();

// Simple in-memory rate limiter to prevent runaway OpenAI spend
interface RateLimitEntry {
  count: number;
  resetAt: number;
}
const rateLimitStore = new Map<string, RateLimitEntry>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute window
const RATE_LIMIT_MAX_REQUESTS = 30; // 30 requests per minute per user

function checkRateLimit(identifier: string): { allowed: boolean; remaining: number; resetIn: number } {
  const now = Date.now();
  const entry = rateLimitStore.get(identifier);

  if (!entry || now > entry.resetAt) {
    // Reset or create new entry
    rateLimitStore.set(identifier, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - 1, resetIn: RATE_LIMIT_WINDOW_MS };
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    const resetIn = entry.resetAt - now;
    logger.warn('Rate limit exceeded', { identifier, count: entry.count, resetIn });
    return { allowed: false, remaining: 0, resetIn };
  }

  entry.count++;
  return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - entry.count, resetIn: entry.resetAt - now };
}

// In-memory session storage (for fallback mode - use Redis in production for scale)
interface PlaygroundSession {
  id: string;
  patientId?: string;
  language: 'en' | 'es';
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  createdAt: Date;
  lastActivityAt: Date;
  transcriptId?: string; // Database transcript ID
  conversationId: string; // For grouping related conversations
  userId?: string; // User who created this session
  agentProfile: PlaygroundVoiceAgentProfile;
  setupSummary?: {
    model: string;
    language: 'en' | 'es';
    hasPatientId: boolean;
    hasPatientContext: boolean;
    hasProtocol: boolean;
    promptLength: number;
    initialMessageCount: number;
  };
  patientContextCache?: Record<string, unknown>;
}

const sessions = new Map<string, PlaygroundSession>();

function getPlaygroundHttpTools(profile: PlaygroundVoiceAgentProfile) {
  if (!isSimplePlaygroundRealtimeProfile(profile)) {
    // A playground session has no patient, so nobody here is on the ED
    // transitions lane: record_coverage_status is removed outright rather than
    // advertised to every session in a flag-on org (a tool schema is prompt
    // text). No-op with the flag off — the tool is not in the list at all.
    return filterToolsForPatientLane(getPatientFacingAITools(), false);
  }

  return getPlaygroundVoiceRealtimeTools(profile).map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

// Clean up old sessions every 5 minutes
setInterval(
  () => {
    const now = Date.now();
    const timeout = 30 * 60 * 1000; // 30 minutes
    for (const [id, session] of sessions.entries()) {
      if (now - session.lastActivityAt.getTime() > timeout) {
        // Save transcript before cleanup if it exists
        if (session.transcriptId && session.patientId) {
          saveTranscriptToDatabase(session).catch((err) => {
            logger.error('Error saving transcript on cleanup', err);
          });
        }
        sessions.delete(id);
        logger.info('Cleaned up stale playground session', { sessionId: id });
      }
    }
  },
  5 * 60 * 1000
);

// Helper function to save transcript to database
async function saveTranscriptToDatabase(session: PlaygroundSession) {
  logger.info('saveTranscriptToDatabase called', {
    sessionId: session.id,
    patientId: session.patientId,
    transcriptId: session.transcriptId,
  });

  if (!session.patientId) {
    // Log a clear diagnostic when required identifiers are missing
    logger.warn('Patient id or transcript id missing?', {
      sessionId: session.id,
      patientId: session.patientId,
      transcriptId: session.transcriptId,
    });
    // Keep previous more-specific warning for compatibility
    logger.warn('Cannot save transcript without patientId', { sessionId: session.id });
    return;
  }

  try {
    // Store all messages (system, user, assistant) for complete conversation context
    // The admin dashboard filters out system messages for display as needed
    const allMessages = session.messages;

    if (session.transcriptId) {
      // Update existing transcript
      await transcriptRepository.update(session.transcriptId, allMessages);
      setImmediate(() => emitTranscriptUpdated(session.transcriptId!));
      logger.info('Updated transcript in database', {
        transcriptId: session.transcriptId,
        messageCount: allMessages.length,
        roles: allMessages.map(m => m.role).join(','),
      });
    }

    // If there was no transcriptId, log that we skipped creating/updating
    if (!session.transcriptId) {
      logger.info('No transcriptId present; skipped creating/updating transcript', {
        sessionId: session.id,
        patientId: session.patientId,
      });
    }
  } catch (error) {
    logger.error('Failed to save transcript to database', error);
    throw error;
  }
}

// Initialize OpenAI client
let openaiClient: OpenAIClient;
try {
  openaiClient = createOpenAIClient();
} catch (error) {
  logger.error('Failed to initialize OpenAI client for playground', error);
}

/**
 * POST /api/playground/session
 * Create a new playground chat session
 */
router.post('/session', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId, language = 'en', patientContext, protocol } = req.body;
    const agentProfile = normalizePlaygroundVoiceAgentProfile(
      typeof req.body?.agentProfile === 'string' ? req.body.agentProfile : undefined
    );
    const userId = req.user?.id;

    logger.info('Creating playground session', {
      patientId,
      language,
      userId,
      hasContext: !!patientContext,
      protocol,
      agentProfile,
    });

    // Generate session ID and conversation ID
    const sessionId = `playground_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    const conversationId = randomUUID();

    // Get patient context if patientId is provided
    let systemPrompt = OpenAIClient.getSystemPrompt();
    const isSpanish = language === 'es';
    const styleGuide = isSpanish ? LANGUAGE_STYLE_RULES_ES : LANGUAGE_STYLE_RULES_EN;

    // Build protocol instruction if provided (but not patient context - that gets appended to patient history)
    let sessionInstructions = '';
    if (protocol) {
      sessionInstructions += `\nProtocol for this session: ${protocol}\n`;
    }

    let enhancedPrompt = `${systemPrompt}

Follow these style rules:
${styleGuide}

Conversation flow:
1. Greet the patient briefly.
2. Ask one short question at a time.
3. Use plain words and short sentences.
4. If you escalate, explain you will alert their care team.
${sessionInstructions}
`;

    let diseasePhase: string | undefined;
    let patientContextCache: Record<string, unknown> | undefined;

    if (patientId) {
      const patient = await patientRepository.findById(patientId);
      if (!patient) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }

      // Fetch memories, HF profile, and medications table in parallel
      const [memoryPromptState, hfProfile, medsTableMeds] = await Promise.all([
        buildPatientMemoryAgenda(patient.id),
        fetchHfProfile(patientId),
        fetchPatientMedications(patientId),
      ]);
            const hfContext = hfProfile ? extractHfProfileContext(hfProfile) : null;

      const historyParts: string[] = [];
      let caseContextMeds: string[] = [];

      if (patient?.caseContext) {
        try {
          const caseContext = JSON.parse(patient.caseContext);
          caseContextMeds = caseContext.medications || [];
          if (caseContext.backgroundInfo) historyParts.push(caseContext.backgroundInfo);
          if (caseContext.socialContext)
            historyParts.push(`Social context: ${caseContext.socialContext}`);
          if (caseContext.familyInfo) historyParts.push(`Family: ${caseContext.familyInfo}`);
          if (caseContext.emotionalState)
            historyParts.push(`Emotional state: ${caseContext.emotionalState}`);
          if (caseContext.caseManagerNotes)
            historyParts.push(`Case manager notes: ${caseContext.caseManagerNotes}`);
          if (caseContext.diseasePhase)
            historyParts.push(`Disease phase: ${caseContext.diseasePhase}`);
          if (caseContext.ejectionFraction)
            historyParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
          if (caseContext.keyConcerns?.length)
            historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
          diseasePhase = caseContext.diseasePhase || patient?.diseasePhase;
        } catch (e) {
          logger.warn('Failed to parse patient case context', {
            patientId,
            error: (e as Error).message,
          });
        }
      }

      // Merge HF profile data
      if (hfContext?.clinicalSummary) historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
      if (hfContext?.briefNarrative) historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
      const medications = mergePatientMedications(
        patient,
        medsTableMeds,
        caseContextMeds,
        hfContext?.medications || []
      );

      const baseHistory = historyParts.join('\n\n') || 'No detailed history provided';
      const fullHistory = patientContext
        ? `${baseHistory}\n\nAdditional session context: ${patientContext}`
        : baseHistory;

      const fullCaseContext = {
        firstName: patient?.firstName || undefined,
        lastName: patient?.lastName || undefined,
        age: hfContext?.age,
        medications,
        history: fullHistory,
        condition: 'heart failure',
        patientMemoryContext: memoryPromptState.criticalContext,
        hfClinicalSummary: hfContext?.clinicalSummary,
        hfSocialDeterminants: hfContext?.socialDeterminants,
        hfDischargeInstructions: hfContext?.dischargeInstructions,
        hfBriefNarrative: hfContext?.briefNarrative,
        hfFullProfileText: hfContext?.fullProfileText,
      };

      if (!diseasePhase) diseasePhase = patient?.diseasePhase ?? undefined;
      enhancedPrompt = OpenAIClient.buildPatientContextPrompt(enhancedPrompt, fullCaseContext);
      patientContextCache = fullCaseContext as Record<string, unknown>;

      logger.info('Built patient context for playground session', {
        sessionId,
        patientId,
        diseasePhase,
        hasHfProfile: !!hfContext,
        medicationCount: medications.length,
      });
    }

    // Build final system prompt with escalation detection. Simple realtime
    // playground profiles use their own lean prompts and selected tools.
    const simpleSystemPrompt = getPlaygroundVoiceSystemPrompt(agentProfile);
    const finalSystemPrompt =
      simpleSystemPrompt ?? buildSystemPromptWithEscalations(enhancedPrompt, diseasePhase);

    // Create session
    const session: PlaygroundSession = {
      id: sessionId,
      patientId,
      language,
      messages: [{ role: 'system', content: finalSystemPrompt }],
      createdAt: new Date(),
      lastActivityAt: new Date(),
      conversationId,
      userId,
      agentProfile,
      setupSummary: {
        model: openaiClient.model,
        language,
        hasPatientId: !!patientId,
        hasPatientContext: !!patientContext,
        hasProtocol: !!protocol,
        promptLength: finalSystemPrompt.length,
        initialMessageCount: 1,
      },
      patientContextCache,
    };

    // Create transcript in database if patientId is provided
    if (patientId) {
      try {
        logger.info('Attempting to create transcript', {
          patientId,
          conversationId,
          createdByUserId: userId,
          hasPatientContext: !!patientContext,
          hasProtocol: !!protocol,
        });
        const transcript = await transcriptRepository.create({
          patientId,
          conversationId,
          messages: [], // Start with empty, will update after greeting
          createdByUserId: userId,
          systemPatientPrompt: patientContext || undefined, // Store session-specific patient context
          assistantPrompt: protocol || undefined, // Store protocol/instructions
        });
        session.transcriptId = transcript.id;
        logger.info('Created transcript for playground session', {
          sessionId,
          transcriptId: transcript.id,
          userId,
          savedPatientContext: !!patientContext,
          savedProtocol: !!protocol,
        });
      } catch (error) {
        logger.error('Failed to create transcript', {
          message: (error as Error).message,
          stack: (error as Error).stack,
          patientId,
          conversationId,
          createdByUserId: userId,
        });
        // Continue without transcript - session will still work
      }
    }

    sessions.set(sessionId, session);
    logger.info('Playground HTTP setup', {
      sessionId,
      setup: session.setupSummary,
      patientId,
      transcriptId: session.transcriptId,
    });

    // Use a static greeting to avoid calling OpenAI on every session creation
    // This prevents unexpected spend when users just open the playground
    // The AI will respond naturally after the first user message
    const greeting = isSpanish
      ? 'Hola, soy Heather, tu compañera de cuidado de IA. ¿Cómo te sientes hoy?'
      : 'Hi, I\'m Heather, your AI care companion. How are you feeling today?';

    // Add greeting to session
    session.messages.push({ role: 'assistant', content: greeting });

    // Save initial greeting to transcript
    if (session.transcriptId) {
      await saveTranscriptToDatabase(session);
    }

    logger.info('Playground session created (static greeting)', {
      sessionId,
      patientId,
      transcriptId: session.transcriptId,
    });

    res.json({
      sessionId,
      greeting,
      patientId,
      language,
      transcriptId: session.transcriptId,
    });
  } catch (error) {
    logger.error('Error creating playground session', error);
    res.status(500).json({ error: 'Failed to create session' });
  }
});

/**
 * POST /api/playground/message
 * Send a message in a playground session
 */
router.post('/message', requireAuth, async (req: Request, res: Response) => {
  // Rate limiting to prevent runaway OpenAI spend
  const rateLimitId = req.user?.id || req.ip || 'anonymous';
  const rateCheck = checkRateLimit(`playground:${rateLimitId}`);
  if (!rateCheck.allowed) {
    logger.warn('Rate limit exceeded for playground message', { userId: req.user?.id, ip: req.ip });
    res.status(429).json({
      error: 'Too many requests. Please wait before sending more messages.',
      retryAfterMs: rateCheck.resetIn,
    });
    return;
  }

  try {
    const { sessionId, message } = req.body;

    if (!sessionId || !message) {
      res.status(400).json({ error: 'Missing required fields: sessionId, message' });
      return;
    }

    const session = sessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found or expired' });
      return;
    }

    logger.info('Processing playground message', { sessionId, messageLength: message.length });

    // Update session activity
    session.lastActivityAt = new Date();

    // FEATURE_SYMPTOM_CHECK (dark): the playground runs the check the way texts
    // do (null with the flag off, no lookup), so a test chat shows real behaviour.
    const previousAssistantTurn = [...session.messages].reverse().find((m: any) => m?.role === 'assistant' && typeof m.content === 'string');
    const playPatient =
      session.patientId && isFeatureEnabled('FEATURE_SYMPTOM_CHECK') ? await patientRepository.findById(session.patientId).catch(() => undefined) : undefined;
    const playCheck = playPatient
      ? await beginSmsSymptomCheck({
          patient: playPatient,
          transcriptId: session.transcriptId,
          conversationKey: session.id,
          body: String(message),
          builtLane: 'non_ed',
          surface: 'playground',
          previousAssistantTurn: previousAssistantTurn ? String((previousAssistantTurn as any).content) : null,
        })
      : null;

    // Add user message to history
    session.messages.push({ role: 'user', content: message });

    const tools = playCheck
      ? [...getPlaygroundHttpTools(session.agentProfile), ...playCheck.tools()]
      : getPlaygroundHttpTools(session.agentProfile);

    // Get AI response with escalation detection
    const aiResult = await openaiClient.chat({
      feature: 'playground',
      // FEATURE_SYMPTOM_CHECK (dark): the policy and the open-check block, for this call only.
      messages: playCheck
        ? [...session.messages.slice(0, -1), { role: 'system', content: playCheck.systemBlock(null) ?? '' } as any, ...session.messages.slice(-1)]
        : session.messages,
      temperature: 0.7,
      maxTokens: 500,
      ...(tools.length > 0
        ? {
            tools,
            toolChoice: 'auto' as const,
          }
        : {
            toolChoice: 'none' as const,
          }),
    });
    logger.info('Playground HTTP token usage', {
      sessionId,
      stage: 'initial_response',
      usage: aiResult.usage,
      setup: session.setupSummary,
      patientId: session.patientId,
      transcriptId: session.transcriptId,
      toolCallCount: aiResult.toolCalls?.length || 0,
    });

    // Track AI actions for documentation
    const aiActions: string[] = [];
    let finalAiContent: string;

    // Handle tool calls (escalations, weight, medication, patient memory)
    if (aiResult.toolCalls && aiResult.toolCalls.length > 0 && session.patientId) {
      logger.info('Processing tool calls in playground', {
        sessionId,
        toolCallCount: aiResult.toolCalls.length,
        tools: aiResult.toolCalls.map(tc => tc.function.name),
      });

      const toolResultMap: Record<string, string> = {};

      for (const toolCall of aiResult.toolCalls) {
        const toolArgs = typeof toolCall.function.arguments === 'string'
          ? JSON.parse(toolCall.function.arguments)
          : toolCall.function.arguments;

        if (toolCall.function.name === 'create_escalation') {
          const escalationContent =
            typeof aiResult.message.content === 'string' ? aiResult.message.content : '';
          const escalationResult =
            session.agentProfile === 'simple_model_direct'
              ? await processEscalationToolCall(
                  session.patientId,
                  session.transcriptId, // Link escalation to transcript
                  toolCall.function.arguments,
                  escalationContent,
                  { returnDetailed: true }
                )
              : await processEscalationToolCall(
                  session.patientId,
                  session.transcriptId, // Link escalation to transcript
                  toolCall.function.arguments,
                  escalationContent
                );
          aiActions.push('Created escalation for clinical review');
          if (playCheck) await playCheck.noteModelEscalation(escalationResult, toolArgs?.level, toolArgs?.promptType);
          toolResultMap[toolCall.id] =
            session.agentProfile === 'simple_model_direct'
              ? JSON.stringify(escalationResult)
              : JSON.stringify({
                  success: true,
                  action: toolCall.function.name,
                });
        } else if (toolCall.function.name === 'log_daily_weight') {
          await processWeightLogToolCall(session.patientId, toolCall.function.arguments);
          aiActions.push('Logged daily weight');
          toolResultMap[toolCall.id] = JSON.stringify({
            success: true,
            action: toolCall.function.name,
          });
        } else if (toolCall.function.name === 'log_medication_adherence') {
          await processMedicationAdherenceToolCall(session.patientId, toolCall.function.arguments);
          aiActions.push('Logged medication adherence');
          toolResultMap[toolCall.id] = JSON.stringify({
            success: true,
            action: toolCall.function.name,
          });
        } else if (toolCall.function.name === 'send_care_team_summary') {
          await processCareTeamSummaryToolCall(session.patientId, toolCall.function.arguments);
          aiActions.push('Sent care team summary');
          toolResultMap[toolCall.id] = JSON.stringify({
            success: true,
            action: toolCall.function.name,
          });
        } else if (toolCall.function.name === 'end_conversation') {
          aiActions.push('Ended conversation');
          toolResultMap[toolCall.id] = JSON.stringify({
            success: true,
            action: toolCall.function.name,
            message: 'Conversation can end after the spoken goodbye.',
          });
        } else if (toolCall.function.name === 'query_patient_education') {
          const knowledgeResult = retrievePatientEducation(toolArgs.query);
          aiActions.push('Consulted patient education guidance');
          toolResultMap[toolCall.id] =
            knowledgeResult || 'No specific patient education guidance was found for this query.';
        } else if (toolCall.function.name === 'get_patient_context') {
          const resolution = await resolvePatientContextField({
            field: toolArgs.field,
            patientId: session.patientId,
            cachedContext: (session.patientContextCache || {}) as any,
            channel: 'playground',
            sessionId: session.id,
            includeRawCaseContextDocument: true,
          });
          aiActions.push(`Retrieved patient context section: ${toolArgs.field}`);
          toolResultMap[toolCall.id] = resolution.result;
        } else if (toolCall.function.name === 'get_patient_memory_topic') {
          const memorySummary = await getPatientMemoryTopicToolResult(
            session.patientId,
            toolArgs.topic,
            toolArgs.includeHistory !== false
          );
          aiActions.push(`Retrieved patient memory topic: ${toolArgs.topic}`);
          toolResultMap[toolCall.id] = JSON.stringify(memorySummary);
        } else if (playCheck && toolCall.function.name === CHECK_SYMPTOM_TOOL_NAME) {
          aiActions.push('Ran the symptom check');
          toolResultMap[toolCall.id] = JSON.stringify(await playCheck.handleTool(toolArgs));
        } else {
          toolResultMap[toolCall.id] = JSON.stringify({
            success: true,
            action: toolCall.function.name,
          });
        }
      }

      // --- Tool-call follow-up: send tool results back to the LLM for a proper response ---
      // Add the assistant message (with tool_calls) to the conversation
      const assistantMessageWithTools: any = {
        role: 'assistant',
        content: aiResult.message.content ?? null,
        tool_calls: aiResult.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.function.name,
            arguments: typeof tc.function.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments)
          },
        })),
      };
      session.messages.push(assistantMessageWithTools);

      // Add synthetic tool result messages
      for (const toolCall of aiResult.toolCalls) {
        session.messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResultMap[toolCall.id] || JSON.stringify({ success: true, action: toolCall.function.name }),
        } as any);
      }

      logger.info('Making follow-up LLM call after tool execution', {
        sessionId,
        toolCount: aiResult.toolCalls.length,
        tools: aiResult.toolCalls.map(tc => tc.function.name),
      });

      // Make a follow-up call to get the conversational response
      const followUpResult = await openaiClient.chat({
        feature: 'playground',
        messages: session.messages,
        temperature: 0.7,
        maxTokens: 500,
      });
      logger.info('Playground HTTP token usage', {
        sessionId,
        stage: 'tool_follow_up',
        usage: followUpResult.usage,
        setup: session.setupSummary,
        patientId: session.patientId,
        transcriptId: session.transcriptId,
        toolCallCount: aiResult.toolCalls.length,
      });

      finalAiContent = typeof followUpResult.message.content === 'string'
        ? followUpResult.message.content
        : 'I understand.';

      logger.info('Follow-up LLM response received', {
        sessionId,
        responseLength: finalAiContent.length,
      });
    } else {
      // No tool calls - use original response
      finalAiContent =
        typeof aiResult.message.content === 'string'
          ? aiResult.message.content
          : 'I understand. How else can I help you?';
    }

    finalAiContent = enforcePatientResponseGuardrails({
      response: finalAiContent,
      language: session.language,
      userMessage: message,
      // FEATURE_SYMPTOM_CHECK (dark): as by text.
      ...(playCheck ? { approvedLines: playCheck.approvedLines(), checkFallback: (draft: string) => playCheck.guardrailFallback(draft) } : {}),
    }).response;
    // FEATURE_SYMPTOM_CHECK (dark): the check's fixed lines, as by text.
    if (playCheck) finalAiContent = await playCheck.override(finalAiContent);

    // Add AI response to session
    session.messages.push({ role: 'assistant', content: finalAiContent });

    // Save updated conversation to transcript
    if (session.transcriptId) {
      await saveTranscriptToDatabase(session);
    }

    logger.info('Playground message processed', {
      sessionId,
      transcriptId: session.transcriptId,
      hadToolCalls: aiActions.length > 0,
      aiActions,
    });

    res.json({
      response: finalAiContent,
      sessionId,
      aiActions: aiActions.length > 0 ? aiActions : undefined,
    });
  } catch (error) {
    logger.error('Error processing playground message', error);
    res.status(500).json({ error: 'Failed to process message' });
  }
});

/**
 * POST /api/playground/generate-patient-message
 * Generate a simulated patient response using AI
 * Works with both WebSocket and HTTP fallback sessions
 */
router.post('/generate-patient-message', requireAuth, async (req: Request, res: Response) => {
  // Rate limiting
  const rateLimitId = req.user?.id || req.ip || 'anonymous';
  const rateCheck = checkRateLimit(`playground:${rateLimitId}`);
  if (!rateCheck.allowed) {
    logger.warn('Rate limit exceeded for patient message generation', { userId: req.user?.id, ip: req.ip });
    res.status(429).json({
      error: 'Too many requests. Please wait before generating more messages.',
      retryAfterMs: rateCheck.resetIn,
    });
    return;
  }

  try {
    const { patientId, transcriptId, scenario } = req.body;

    if (!patientId) {
      res.status(400).json({ error: 'Missing required field: patientId' });
      return;
    }

    logger.info('Generating simulated patient message', { patientId, transcriptId });

    // Build patient simulator prompt using the same patient data as the main assistant
    let patientContext = 'You are a patient with heart failure who has recently been discharged from the hospital.';

    try {
      const patient = await patientRepository.findById(patientId);
      if (patient) {
        const caseContext = patient.caseContext ? (typeof patient.caseContext === 'string' ? JSON.parse(patient.caseContext) : patient.caseContext) : {};

        // Build patient context from case data (same as main assistant)
        const contextParts: string[] = [];
        if (patient.firstName) contextParts.push(`Your name is ${patient.firstName}${patient.lastName ? ' ' + patient.lastName : ''}.`);
        if (caseContext.age) contextParts.push(`You are ${caseContext.age} years old.`);
        if (caseContext.backgroundInfo) contextParts.push(`Background: ${caseContext.backgroundInfo}`);
        if (caseContext.medications?.length) contextParts.push(`Your medications include: ${caseContext.medications.join(', ')}.`);
        if (caseContext.socialContext) contextParts.push(`Social context: ${caseContext.socialContext}`);
        if (caseContext.familyInfo) contextParts.push(`Family: ${caseContext.familyInfo}`);
        if (caseContext.emotionalState) contextParts.push(`Emotional state: ${caseContext.emotionalState}`);
        if (caseContext.keyConcerns?.length) contextParts.push(`Your key concerns: ${caseContext.keyConcerns.join(', ')}.`);

        if (contextParts.length > 0) {
          patientContext = contextParts.join(' ');
        }
      }
    } catch (e) {
      logger.warn('Failed to load patient context for simulator', { patientId, error: (e as Error).message });
    }

    // Add randomized patient state for variance
    const anxietyLevels = ['calm', 'slightly worried', 'anxious', 'very anxious'];
    const complianceLevels = ['very compliant', 'mostly compliant', 'somewhat resistant', 'defensive'];
    const energyLevels = ['energetic', 'normal', 'tired', 'exhausted'];
    const communicationStyles = ['talkative and detailed', 'brief and to-the-point', 'distracted', 'forgetful'];
    const currentMoods = ['upbeat', 'neutral', 'frustrated', 'worried', 'confused'];

    // Randomly select patient characteristics for this response
    const anxiety = anxietyLevels[Math.floor(Math.random() * anxietyLevels.length)];
    const compliance = complianceLevels[Math.floor(Math.random() * complianceLevels.length)];
    const energy = energyLevels[Math.floor(Math.random() * energyLevels.length)];
    const style = communicationStyles[Math.floor(Math.random() * communicationStyles.length)];
    const mood = currentMoods[Math.floor(Math.random() * currentMoods.length)];

    // Random behavioral flags (varied probabilities for natural conversation)
    const asksOwnQuestion = Math.random() < 0.1; // 10% chance - patient asks their own question
    const mentionsLifestyle = Math.random() < 0.3; // 30% chance - mentions lifestyle factors
    const showsConfusion = Math.random() < 0.25; // 25% chance - expresses confusion
    const expressesDoubt = Math.random() < 0.2; // 20% chance - shows skepticism/resistance

    // Build the patient simulator system prompt with variance
    const simulatorPrompt = `You are a discharged heart failure patient. You are going to have a conversation with an agent designed to assist you. Here is some information about you: ${patientContext}${scenario ? ` Here is some information relevant to this conversation: ${scenario}` : ''}

YOUR CURRENT STATE (changes with each message):
- Anxiety level: ${anxiety}
- Compliance attitude: ${compliance}
- Energy level: ${energy}
- Communication style: ${style}
- Current mood: ${mood}

BEHAVIORAL RULES:
1. Keep responses brief (1-3 sentences typically)
2. Match your emotional state to your anxiety/mood levels
3. ${asksOwnQuestion ? 'Ask a question of your own about something that concerns you' : 'Answer directly without asking follow-up questions this time'}
4. ${mentionsLifestyle ? 'Mention a lifestyle factor (diet, sleep, stress, family situation) that might be affecting you' : 'Focus on your medical symptoms if relevant'}
5. ${showsConfusion ? 'Express some confusion or uncertainty about medical terminology or instructions' : 'Show clear understanding'}
6. ${expressesDoubt ? 'Express mild skepticism or resistance to suggestions (e.g., "I\'ve tried that before..." or "I\'m not sure that will work...")' : 'Be receptive to guidance'}
7. Be authentic - sometimes you're cooperative, sometimes you're having a tough day
8. Don't always volunteer information - sometimes answer minimally
9. Occasionally go off-topic if something else is on your mind

REALISTIC PATIENT BEHAVIORS (mix these in naturally):
- Sometimes forget what you were told last time
- Occasionally misunderstand medical terms
- Express frustration with medication side effects or lifestyle restrictions
- Mention competing priorities (work, family, money concerns)
- Show fatigue from dealing with illness
- Ask practical questions about daily life, not just medical ones

Based on the conversation history below, generate your next response as the patient.`;

    // Get conversation history from transcript (works for both WebSocket and HTTP sessions)
    let conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];

    if (transcriptId) {
      try {
        const transcript = await transcriptRepository.findById(transcriptId);
        if (transcript && Array.isArray(transcript.messages)) {
          conversationHistory = transcript.messages
            .filter(m => m.role === 'user' || m.role === 'assistant')
            .slice(-12) // Last 6 exchanges
            .map(m => ({
              role: m.role as 'user' | 'assistant',
              content: typeof m.content === 'string' ? m.content : ''
            }));
        }
        logger.info('Loaded conversation history from transcript', {
          transcriptId,
          historyLength: conversationHistory.length
        });
      } catch (e) {
        logger.warn('Failed to load transcript for conversation history', { transcriptId, error: (e as Error).message });
      }
    }

    // Call OpenAI to generate patient response
    const patientMessages = [
      { role: 'system' as const, content: simulatorPrompt },
      ...conversationHistory
    ];

    const result = await openaiClient.chat({
      feature: 'playground',
      messages: patientMessages,
      temperature: 0.8, // Higher temperature for more varied patient responses
      maxTokens: 150,
      tools: [], // No tools for patient simulator
      toolChoice: undefined,
    });

    const generatedMessage = typeof result.message.content === 'string'
      ? result.message.content.trim()
      : 'I\'m not sure how to respond.';

    logger.info('Generated patient message', {
      patientId,
      transcriptId,
      messageLength: generatedMessage.length
    });

    res.json({
      message: generatedMessage,
    });
  } catch (error) {
    logger.error('Error generating patient message', error);
    res.status(500).json({ error: 'Failed to generate patient message' });
  }
});

/**
 * DELETE /api/playground/session/:id
 * End a playground session and finalize transcript
 */
router.delete('/session/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const session = sessions.get(id);
    if (session) {
      // Save final transcript before deleting session
      if (session.transcriptId) {
        await saveTranscriptToDatabase(session);
        logger.info('Finalized transcript on session end', {
          sessionId: id,
          transcriptId: session.transcriptId,
          messageCount: session.messages.filter((m) => m.role !== 'system').length,
        });
      }

      // Generate care management note if we have a transcript and patient
      if (session.transcriptId && session.patientId) {
        try {
          const transcript = await transcriptRepository.findById(session.transcriptId);
          const patient = await patientRepository.findById(session.patientId);

          if (transcript && patient) {
            // Check if there are actual conversation messages (not just system)
            const hasConversation = session.messages.some(m => m.role === 'user' || m.role === 'assistant');

            if (hasConversation) {
              logger.info('Generating care management note for playground session', {
                sessionId: id,
                patientId: session.patientId,
                transcriptId: session.transcriptId,
              });

              const note = await generateCareManagementNote({
                patient,
                transcript,
                channel: 'sms', // HTTP text mode is more like SMS than voice
                outcome: 'completed',
                startedAt: session.createdAt,
                endedAt: new Date(),
                careManagerName: 'Heather (AI Care Companion)',
              });

              await aiInteractionRepository.create({
                patientId: session.patientId,
                interactionType: 'care_mgmt_followup',
                channel: 'sms',
                status: 'completed',
                summary: note,
                clinicalFlags: null,
                sentiment: null,
                startedAt: session.createdAt,
                endedAt: new Date(),
              });

              logger.info('Care management note saved for playground session', {
                sessionId: id,
                patientId: session.patientId,
              });
            }
          }
        } catch (error) {
          logger.error('Failed to generate care management note', error, {
            sessionId: id,
          });
          // Don't throw - session cleanup should continue
        }
      }

      sessions.delete(id);
      logger.info('Playground session ended', { sessionId: id });
      res.json({ success: true, transcriptId: session.transcriptId });
    } else {
      res.status(404).json({ error: 'Session not found' });
    }
  } catch (error) {
    logger.error('Error ending playground session', error);
    res.status(500).json({ error: 'Failed to end session' });
  }
});

/**
 * GET /api/playground/session/:id
 * Get session status (for polling)
 */
router.get('/session/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const session = sessions.get(id);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    res.json({
      sessionId: session.id,
      patientId: session.patientId,
      language: session.language,
      messageCount: session.messages.length,
      createdAt: session.createdAt.toISOString(),
      lastActivityAt: session.lastActivityAt.toISOString(),
      transcriptId: session.transcriptId,
    });
  } catch (error) {
    logger.error('Error fetching session status', error);
    res.status(500).json({ error: 'Failed to fetch session' });
  }
});

/**
 * GET /api/playground/transcripts
 * Get all playground transcripts for the current user
 */
router.get('/transcripts', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'User not authenticated' });
      return;
    }

    const transcripts = await transcriptRepository.findByUserId(userId);

    res.json({
      transcripts: transcripts.map((t) => ({
        id: t.id,
        patientId: t.patientId,
        conversationId: t.conversationId,
        messageCount: Array.isArray(t.messages) ? t.messages.length : 0,
        startedAt: t.startedAt,
        updatedAt: t.updatedAt,
      })),
      count: transcripts.length,
    });
  } catch (error) {
    logger.error('Error fetching user transcripts', error);
    res.status(500).json({ error: 'Failed to fetch transcripts' });
  }
});

/**
 * GET /api/playground/transcripts/:id
 * Get a specific transcript by ID
 */
router.get('/transcripts/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;

    const transcript = await transcriptRepository.findById(id);

    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    // Check if user owns this transcript or is admin
    if (transcript.createdByUserId !== userId && req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    res.json(transcript);
  } catch (error) {
    logger.error('Error fetching transcript', error);
    res.status(500).json({ error: 'Failed to fetch transcript' });
  }
});

export default router;
