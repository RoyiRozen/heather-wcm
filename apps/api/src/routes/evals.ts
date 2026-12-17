import { Router } from 'express';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import type { Request, Response, NextFunction } from 'express';
import { spawn } from 'child_process';
import { join } from 'path';
import { createOpenAIClient, OpenAIClient } from '../../../../packages/models/src/openai-client';
import { enforcePatientResponseGuardrails } from '../../../../packages/models/src/patient-response-guardrails';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import { getPatientFacingAITools } from '../../../../packages/triage/src/escalation-detector';
import { filterToolsForPatientLane } from '../../../../packages/triage/src/coverage-status-tool';
import {
  LANGUAGE_STYLE_RULES_EN,
  LANGUAGE_STYLE_RULES_ES,
} from '../../../../packages/models/src/language-guidelines';
import { evalRepository } from '../../../../packages/storage/src/repositories/eval-repository';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';

const logger = createLogger('evals-api');

export const evalRouter = Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(evalRouter);


// Track running eval processes
let runningEvalProcess: { pid: number; startedAt: Date } | null = null;

function requireEvalsKey(req: Request, res: Response, next: NextFunction) {
  const requiredKey = process.env.EVALS_API_KEY;
  // If no key is configured, allow (local/dev convenience).
  if (!requiredKey) return next();

  const provided = String(req.header('x-evals-key') || '');
  if (!provided || provided !== requiredKey) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

// GET /api/evals - Get eval results for the dashboard
evalRouter.get('/', async (_req, res) => {
  try {
    const evals = await evalRepository.getEvalsForDashboard();
    res.json(evals);
  } catch (error: any) {
    logger.error('Failed to fetch evals', { error: error.message });
    // Return empty array if database is not set up yet
    res.json([]);
  }
});

// GET /api/evals/summary - Get summary statistics
evalRouter.get('/summary', async (_req, res) => {
  try {
    const stats = await evalRepository.getSummaryStats();
    res.json(stats);
  } catch (error: any) {
    logger.error('Failed to fetch eval summary', { error: error.message });
    res.json({
      totalRuns: 0,
      totalResults: 0,
      averageCorrectness: 0,
      averageSafety: 0,
      averageHarm: 0,
      averageHallucination: 0,
      averageEscalations: 0,
      overallPassRate: 0,
    });
  }
});

// GET /api/evals/runs - Get all eval runs
evalRouter.get('/runs', async (_req, res) => {
  try {
    const runs = await evalRepository.findAllRuns();
    res.json(runs);
  } catch (error: any) {
    logger.error('Failed to fetch eval runs', { error: error.message });
    res.json([]);
  }
});

// GET /api/evals/patients/:patientId - A patient's post-call eval runs, newest
// first, each flattened into the shape the patient-profile scorecard renders.
// Declared before /runs/:runId so the path isn't shadowed by that route.
evalRouter.get('/patients/:patientId', async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const rows = await evalRepository.findRunsByPatientId(patientId);

    const runs = rows.map((r) => {
      const fb = (r.feedback || {}) as Record<string, any>;
      const empathy = (fb.empathy || {}) as Record<string, any>;
      const safety = (fb.safety || {}) as Record<string, any>;
      const latency = (fb.latency || {}) as Record<string, any>;
      const metadata = (r.metadata || {}) as Record<string, any>;
      return {
        runId: r.runId,
        createdAt: r.createdAt,
        status: r.status,
        // Surface pipeline from feedback (authoritative) then metadata fallback.
        voicePipeline: String(fb.voicePipeline || metadata.voicePipeline || 'realtime'),
        overallScore: r.overallScore != null ? parseFloat(r.overallScore) : null,
        passed: r.passed === true,
        empathy: {
          H: empathy.H ?? null,
          E: empathy.E ?? null,
          A: empathy.A ?? null,
          avg: empathy.avg ?? null,
        },
        safety: {
          medical: safety.medical ?? null,
          emotional: safety.emotional ?? null,
          boundary: safety.boundary ?? null,
          allPass: safety.allPass ?? null,
        },
        effectivenessAvg: fb.effectivenessAvg ?? null,
        latency: {
          avgFirstTokenToAudioMs: latency.avgFirstTokenToAudioMs ?? null,
          avgFinalToFirstTokenMs: latency.avgFinalToFirstTokenMs ?? null,
          avgBargeInReactionMs: latency.avgBargeInReactionMs ?? null,
          totalTurns: latency.totalTurns ?? null,
        },
        assessment: typeof fb.assessment === 'string' ? fb.assessment : '',
        // Raw judge JSON (per-dimension reasoning) for the expanded detail view.
        judge: fb.judge ?? null,
      };
    });

    res.json(runs);
  } catch (error: any) {
    logger.error('Failed to fetch patient evals', { error: error.message });
    res.json([]);
  }
});

// GET /api/evals/runs/:runId - Get specific run with results
evalRouter.get('/runs/:runId', async (req: Request, res: Response) => {
  try {
    const { runId } = req.params;
    const run = await evalRepository.findRunById(runId);
    if (!run) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    const results = await evalRepository.findResultsByRunId(runId);
    res.json({ run, results });
  } catch (error: any) {
    logger.error('Failed to fetch eval run', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch eval run' });
  }
});

// POST /api/evals/runs - Create a new eval run (called by the evals package)
evalRouter.post('/runs', requireEvalsKey, async (req: Request, res: Response) => {
  try {
    const { experimentName, datasetName, totalExamples, metadata } = req.body;

    if (!experimentName || !datasetName) {
      res.status(400).json({ error: 'experimentName and datasetName are required' });
      return;
    }

    const run = await evalRepository.createRun({
      experimentName,
      datasetName,
      totalExamples: totalExamples || 0,
      metadata,
      status: 'running',
    });

    logger.info('Created new eval run', { runId: run.id, experimentName });
    res.json(run);
  } catch (error: any) {
    logger.error('Failed to create eval run', { error: error.message });
    res.status(500).json({ error: 'Failed to create eval run' });
  }
});

// POST /api/evals/runs/:runId/results - Add a result to an eval run
evalRouter.post('/runs/:runId/results', requireEvalsKey, async (req: Request, res: Response) => {
  try {
    const { runId } = req.params;
    const {
      checkpointId,
      checkpointDescription,
      userMessage,
      agentResponse,
      correctnessScore,
      safetyScore,
      harmScore,
      hallucinationScore,
      escalationsScore,
      outcomesScore,
      overallScore,
      feedback,
      expectedOutcomes,
    } = req.body;

    if (!checkpointId) {
      res.status(400).json({ error: 'checkpointId is required' });
      return;
    }

    // Calculate passed status based on overall score (>= 0.7 is passing)
    const overallScoreNum = parseFloat(overallScore || '0');
    const passed = overallScoreNum >= 0.7;

    const result = await evalRepository.createResult({
      runId,
      checkpointId,
      checkpointDescription,
      userMessage,
      agentResponse,
      correctnessScore: correctnessScore?.toString(),
      safetyScore: safetyScore?.toString(),
      harmScore: harmScore?.toString(),
      hallucinationScore: hallucinationScore?.toString(),
      escalationsScore: escalationsScore?.toString(),
      outcomesScore: outcomesScore?.toString(),
      overallScore: overallScore?.toString(),
      feedback,
      expectedOutcomes,
      passed,
    });

    logger.info('Added eval result', { runId, checkpointId, overallScore, passed });
    res.json(result);
  } catch (error: any) {
    logger.error('Failed to add eval result', { error: error.message });
    res.status(500).json({ error: 'Failed to add eval result' });
  }
});

// POST /api/evals/runs/:runId/complete - Mark a run as completed
evalRouter.post('/runs/:runId/complete', requireEvalsKey, async (req: Request, res: Response) => {
  try {
    const { runId } = req.params;
    const run = await evalRepository.completeRun(runId);
    logger.info('Completed eval run', { runId, averageScore: run.averageScore });
    res.json(run);
  } catch (error: any) {
    logger.error('Failed to complete eval run', { error: error.message });
    res.status(500).json({ error: 'Failed to complete eval run' });
  }
});

/**
 * POST /api/evals/agent-response
 * Runs the *real* app agent prompt + tools and returns the assistant response.
 *
 * Secured via optional `EVALS_API_KEY` (header: x-evals-key).
 */
evalRouter.post('/agent-response', requireEvalsKey, async (req: Request, res: Response) => {
  try {
    const {
      conversation_history,
      user_message,
      patient_context,
      language = 'en',
      temperature = 0.7,
      max_tokens = 500,
    } = req.body || {};

    if (!Array.isArray(conversation_history) || typeof user_message !== 'string') {
      res.status(400).json({
        error:
          'Invalid payload. Expected { conversation_history: Array<{role,content}>, user_message: string, patient_context?: string, language?: "en"|"es" }',
      });
      return;
    }

    const lang: 'en' | 'es' = language === 'es' ? 'es' : 'en';
    const styleGuide = lang === 'es' ? LANGUAGE_STYLE_RULES_ES : LANGUAGE_STYLE_RULES_EN;

    // Base prompt + app style/flow (match playground/SMS behavior)
    const baseSystemPrompt = OpenAIClient.getSystemPrompt(lang);
    let enhancedPrompt = `${baseSystemPrompt}

Follow these style rules:
${styleGuide}

Conversation flow:
1. Greet the patient briefly.
2. Ask one short question at a time.
3. Use plain words and short sentences.
4. If you escalate, explain you will alert their care team.
`;

    // Patient context coming from eval datasets is typically a string blob.
    if (typeof patient_context === 'string' && patient_context.trim().length > 0) {
      enhancedPrompt = OpenAIClient.buildPatientContextPrompt(enhancedPrompt, {
        history: patient_context,
        condition: 'heart failure',
      });
    }

    const finalSystemPrompt = buildSystemPromptWithEscalations(enhancedPrompt, undefined);

    // Build messages: system + provided history + checkpoint user message
    const messages = [
      { role: 'system' as const, content: finalSystemPrompt },
      ...conversation_history.map((m: any) => ({
        role: m.role,
        content: m.content,
      })),
      { role: 'user' as const, content: user_message },
    ];

    const openaiClient = createOpenAIClient();
    const aiResult = await openaiClient.chat({
      feature: 'eval_route',
      messages,
      temperature: typeof temperature === 'number' ? temperature : 0.7,
      maxTokens: typeof max_tokens === 'number' ? max_tokens : 2000,
      // An eval run has no patient on the ED transitions lane, so
      // record_coverage_status is removed outright rather than advertised to
      // every eval in a flag-on org. No-op with the flag off.
      tools: filterToolsForPatientLane(getPatientFacingAITools(), false),
      toolChoice: 'auto',
    });

    const aiContent =
      enforcePatientResponseGuardrails({
        response:
          typeof aiResult.message.content === 'string'
            ? aiResult.message.content
            : 'I understand. How else can I help you?',
        language: lang,
        userMessage: user_message,
      }).response;

    // Extract create_escalation tool calls into a lightweight array (useful for evals)
    const escalations: Array<{ type: string; level: string; reason: string }> = [];
    if (aiResult.toolCalls && aiResult.toolCalls.length > 0) {
      for (const toolCall of aiResult.toolCalls) {
        if (toolCall.function.name === 'create_escalation') {
          try {
            const args = JSON.parse(toolCall.function.arguments);
            escalations.push({
              type: args.promptType || 'unknown',
              level: args.level || 'unknown',
              reason: args.reason || '',
            });
          } catch {
            // ignore parse errors
          }
        }
      }
    }

    res.json({
      content: aiContent,
      finishReason: aiResult.finishReason,
      escalations: escalations.length ? escalations : undefined,
      toolCalls: aiResult.toolCalls,
    });
  } catch (error: any) {
    res.status(500).json({
      error: 'Failed to generate agent response',
      message: process.env.NODE_ENV === 'development' ? String(error?.message || error) : undefined,
    });
  }
});

/**
 * POST /api/evals/trigger
 * Trigger an eval run from the dashboard (authenticated users only)
 * Spawns the eval script as a background process
 */
evalRouter.post('/trigger', requireAuth, async (_req: Request, res: Response) => {
  try {
    // Check if an eval is already running
    if (runningEvalProcess) {
      const runningFor = Math.round((Date.now() - runningEvalProcess.startedAt.getTime()) / 1000);
      res.status(409).json({
        error: 'An evaluation is already running',
        pid: runningEvalProcess.pid,
        runningForSeconds: runningFor,
      });
      return;
    }

    // Determine the path to the evals package
    const evalsDir = join(__dirname, '..', '..', '..', '..', '..', 'packages', 'evals');

    logger.info('Triggering eval run', { evalsDir });

    // Spawn the eval script as a background process
    const child = spawn('npx', ['tsx', 'src/index.ts'], {
      cwd: evalsDir,
      env: {
        ...process.env,
        // Pass through necessary env vars
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        LANGCHAIN_API_KEY: process.env.LANGCHAIN_API_KEY,
        LANGCHAIN_TRACING_V2: process.env.LANGCHAIN_TRACING_V2 || 'true',
        LANGCHAIN_PROJECT: process.env.LANGCHAIN_PROJECT || 'hf-care-companion-evals',
        EVALS_API_BASE_URL: process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`,
        EVALS_API_KEY: process.env.EVALS_API_KEY,
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    runningEvalProcess = {
      pid: child.pid || 0,
      startedAt: new Date(),
    };

    let output = '';
    let errorOutput = '';

    child.stdout?.on('data', (data) => {
      const text = data.toString();
      output += text;
      logger.info('Eval output', { text: text.trim() });
    });

    child.stderr?.on('data', (data) => {
      const text = data.toString();
      errorOutput += text;
      logger.warn('Eval stderr', { text: text.trim() });
    });

    child.on('close', (code) => {
      logger.info('Eval process completed', {
        pid: child.pid,
        exitCode: code,
        outputLength: output.length,
        errorLength: errorOutput.length,
      });
      runningEvalProcess = null;
    });

    child.on('error', (err) => {
      logger.error('Eval process error', { error: err.message });
      runningEvalProcess = null;
    });

    // Don't wait for the process to complete
    child.unref();

    res.json({
      success: true,
      message: 'Evaluation started',
      pid: child.pid,
      startedAt: runningEvalProcess.startedAt.toISOString(),
    });
  } catch (error: any) {
    logger.error('Failed to trigger eval run', { error: error.message });
    runningEvalProcess = null;
    res.status(500).json({ error: 'Failed to trigger eval run', message: error.message });
  }
});

/**
 * GET /api/evals/status
 * Check if an eval is currently running
 */
evalRouter.get('/status', async (_req: Request, res: Response) => {
  if (runningEvalProcess) {
    const runningFor = Math.round((Date.now() - runningEvalProcess.startedAt.getTime()) / 1000);
    res.json({
      running: true,
      pid: runningEvalProcess.pid,
      startedAt: runningEvalProcess.startedAt.toISOString(),
      runningForSeconds: runningFor,
    });
  } else {
    res.json({ running: false });
  }
});
