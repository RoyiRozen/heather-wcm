import { EventEmitter } from 'events';
import { createLogger } from '../../../../packages/common/src/logger';
import { OpenAIClient } from '../../../../packages/models/src/openai-client';
import {
  detectAutoSafetyEscalationFromTranscript,
  emergencyEvidenceInLiveTurns,
  liveEvidenceProbeQuestion,
  NEEDS_LIVE_EVIDENCE_REASON_FOR_HEATHER,
  processEscalationToolCall,
} from '../../../../packages/triage/src/escalation-detector';
import {
  escalationPrompts,
  getEscalationPrompt,
  weightGainRapidEscalationFollowUpFocus,
  type EscalationPrompt,
} from '../../../../packages/triage/src/escalation-prompts';
import {
  ESCALATION_ZONE_REFERENCE,
  NEW_OR_WORSENING_BASELINE_GUIDANCE,
} from '../../../../packages/triage/src/escalation-zones';
import { buildEmergency911Repeat } from '../../../../packages/triage/src/emergency-tier-script';
import {
  buildPatientBaselineSnapshot,
  adjustEscalationForBaseline,
  type PatientBaselineSnapshot,
} from '../../../../packages/triage/src/baseline-reasoning';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

/** How long activation will wait for the baseline snapshot before proceeding without it. */
const BASELINE_SNAPSHOT_WAIT_MS = 1500;

const logger = createLogger('escalation-listener');

type EscalationLevel = 'moderate' | 'urgent' | 'emergency';
type EscalationSource =
  | 'listener_model'
  | 'automatic_safety_fallback'
  | 'assistant_tool_call';

interface ConversationSnapshotTurn {
  role: 'user' | 'assistant';
  content: string;
}

interface PendingTurnEvaluation {
  transcript: string;
  conversationHistory: ConversationSnapshotTurn[];
  promptPhase?: string;
}

interface ModelEscalationDecision {
  shouldEscalate: boolean;
  promptType?: string | null;
  level?: EscalationLevel | null;
  reason?: string | null;
  confidence?: number | null;
}

export interface EscalationListenerState {
  detected: boolean;
  followUpCount: number;
  maxFollowUps: number;
  shouldEndCall: boolean;
  escalationId?: string;
  promptType?: string;
  level?: EscalationLevel;
  reason?: string;
  patientMessage?: string;
  source?: EscalationSource;
}

export interface EscalationEvaluationResult {
  turnId: number;
  shouldEscalate: boolean;
  source:
    | EscalationSource
    | 'none'
    | 'already_active'
    | 'missing_patient_context'
    | 'needs_live_evidence'
    | 'symptom_check'
    | 'stale';
  escalationId?: string;
  promptType?: string;
  level?: EscalationLevel;
  reason?: string;
  patientMessage?: string;
  /** Set when an emergency was rejected for lacking live evidence — the one question to ask now. */
  clarificationQuestion?: string;
}

/**
 * Tool-result shape returned to the model when a create_escalation call in
 * triage_tool mode is rejected by the live-evidence gate (no row created).
 */
export interface NeedsLiveEvidenceToolResult {
  status: 'needs_live_evidence';
  escalationId: null;
  level: 'urgent';
  promptType: string;
  speakToPatient: string;
  reasonForHeather: string;
}

interface ActiveEscalation {
  escalationId: string;
  promptType: string;
  level: EscalationLevel;
  reason: string;
  patientMessage: string;
  source: EscalationSource;
  assistantFollowUpResponses: number;
  maxAssistantFollowUpResponses: number;
  activatedAt: number;
}

function normalizeEscalationPromptSummary(prompt: EscalationPrompt): string {
  const keywords = prompt.keywords.slice(0, 6).join(', ');
  return [
    `- id: ${prompt.id}`,
    `  name: ${prompt.name}`,
    `  zone: ${prompt.zone}`,
    `  level: ${prompt.level}`,
    `  criteria: ${prompt.criteria}`,
    `  keywords: ${keywords}`,
  ].join('\n');
}

function buildEscalationListenerSystemPrompt(): string {
  const promptCatalog = escalationPrompts.map(normalizeEscalationPromptSummary).join('\n');

  return `You are a dedicated escalation listener that runs beside a live care companion.

Your only job is to classify whether the latest patient turn should trigger an escalation to the care team right now, and at what triage zone/level.

${ESCALATION_ZONE_REFERENCE}

${NEW_OR_WORSENING_BASELINE_GUIDANCE}

Rules:
- Focus on the latest patient turn first, but use the recent transcript for context.
- Decide using the zone model above: set level="emergency" for RED, and level="urgent" or "moderate" for YELLOW. Stable / at-baseline findings are not escalations.
- Escalate on findings that are NEW or WORSENING vs. the patient's baseline. A long-standing, unchanged, stable symptom is not an escalation on its own.
- Raise the level when worsening symptoms cluster together (e.g. more breathlessness + new swelling + weight gain) or when the patient is recently discharged or already fragile.
- Only escalate when the criteria are clearly met. If the transcript is ambiguous, incomplete, or only mildly concerning, return shouldEscalate=false.
- Emergency (RED) symptoms such as chest pain, syncope, collapse, or clearly dangerous breathing symptoms should escalate immediately at level="emergency".
- TEACH-BACK: the protocol asks the patient to repeat back WHEN they would call 9-1-1. A patient reciting the taught criteria in hypothetical form ("I'd call 911 if I had chest pain", "if I passed out I should call 911") is answering the question correctly and is NOT reporting a symptom — return shouldEscalate=false. This applies ONLY to clearly hypothetical recitations that reference calling 9-1-1 or the ER. If the patient says they are having the symptom NOW, or refers to a symptom they already have ("if this chest pain keeps up"), escalate normally.
- Do not write a patient-facing response.
- Do not mention tools, policies, or internal reasoning.
- Return strict JSON only.

Allowed escalation prompt types (each tagged with its nominal zone and level):
${promptCatalog}

JSON shape:
{
  "shouldEscalate": boolean,
  "promptType": string | null,
  "level": "moderate" | "urgent" | "emergency" | null,
  "reason": string | null,
  "confidence": number | null
}`;
}

/**
 * The JSON shape in the system prompt above, as a schema. Anthropic enforces it
 * (structured output); the OpenAI path keeps json_object mode and ignores it.
 * parseJsonObject and the checks below still run either way.
 */
export const ESCALATION_LISTENER_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    shouldEscalate: { type: 'boolean' },
    promptType: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    level: { anyOf: [{ type: 'string', enum: ['moderate', 'urgent', 'emergency'] }, { type: 'null' }] },
    reason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    confidence: { anyOf: [{ type: 'number' }, { type: 'null' }] },
  },
  required: ['shouldEscalate', 'promptType', 'level', 'reason', 'confidence'],
} as const;

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch (error) {
    logger.warn('Failed to parse escalation listener JSON payload', {
      error: error instanceof Error ? error.message : 'Unknown error',
      rawPreview: raw.substring(0, 300),
    });
    return null;
  }
}

function clampConfidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }

  return Math.max(0, Math.min(1, value));
}

function didAssistantPromiseEscalation(text: string): boolean {
  return /\b(alert|notify|contact|let|tell|message)\b[\w\s]{0,40}\b(care team|clinical team|team|nurse|provider)\b/i.test(
    text
  );
}

export class EscalationListenerAgent extends EventEmitter {
  private readonly sessionId: string;
  private readonly openaiClient: OpenAIClient | null;
  private readonly model: string;
  private readonly maxAssistantFollowUpResponses: number;
  private patientId?: string;
  private transcriptId?: string;
  private latestTurnId = 0;
  private activeEscalation?: ActiveEscalation;
  private activationInFlight = false;
  /** The patient's user turns from THIS call (most recent last) — live-evidence gate input. */
  private recentUserTurns: string[] = [];
  /** One-turn clarification directive set when an emergency was rejected for lacking live evidence. */
  private pendingClarification?: { promptType: string; question: string; directive?: string };
  private pendingEvaluations: PendingTurnEvaluation[] = [];
  private readonly baselineReasoningEnabled: boolean;
  // `undefined` = not built yet; `null` = built but unavailable.
  private baselineSnapshot?: PatientBaselineSnapshot | null;
  private baselineSnapshotPromise?: Promise<PatientBaselineSnapshot | null>;

  constructor(
    sessionId: string,
    options?: {
      patientId?: string;
      transcriptId?: string;
      model?: string;
      maxAssistantFollowUpResponses?: number;
    }
  ) {
    super();
    this.sessionId = sessionId;
    this.patientId = options?.patientId;
    this.transcriptId = options?.transcriptId;
    this.maxAssistantFollowUpResponses =
      options?.maxAssistantFollowUpResponses ??
      (() => {
        const configured = parseInt(
          process.env.VOICE_ESCALATION_MAX_FOLLOWUP_RESPONSES || '2',
          10
        );
        return Number.isFinite(configured) && configured > 0 ? configured : 2;
      })();

    this.model = options?.model || resolveLlmModel('escalation_listener').model;

    this.openaiClient = process.env.OPENAI_API_KEY
      ? new OpenAIClient(process.env.OPENAI_API_KEY, this.model)
      : null;

    this.baselineReasoningEnabled =
      process.env.VOICE_BASELINE_REASONING_ENABLED !== 'false';

    // Warm the baseline snapshot in the background if we already have a patient.
    if (this.baselineReasoningEnabled && this.patientId) {
      void this.ensureBaselineSnapshot();
    }

    logger.info('Escalation listener initialized', {
      sessionId,
      patientId: this.patientId,
      hasTranscriptId: !!this.transcriptId,
      model: this.model,
      hasOpenAIClient: !!this.openaiClient,
      maxAssistantFollowUpResponses: this.maxAssistantFollowUpResponses,
    });
  }

  setPatientContext(patientId?: string) {
    this.patientId = patientId;

    logger.info('Escalation listener patient context updated', {
      sessionId: this.sessionId,
      patientId,
      pendingEvaluations: this.pendingEvaluations.length,
    });

    // Warm the baseline snapshot now so it is ready by the time an escalation
    // fires, keeping baseline reasoning off the latency-critical path.
    if (this.baselineReasoningEnabled && patientId) {
      void this.ensureBaselineSnapshot();
    }

    if (!patientId || this.pendingEvaluations.length === 0 || this.activeEscalation) {
      return;
    }

    const pending = [...this.pendingEvaluations];
    this.pendingEvaluations = [];

    for (const evaluation of pending) {
      void this.evaluateUserTurn(evaluation).catch((error) => {
        logger.error('Deferred escalation evaluation failed', error, {
          sessionId: this.sessionId,
          patientId: this.patientId,
        });
      });
    }
  }

  setTranscriptId(transcriptId?: string) {
    this.transcriptId = transcriptId;
  }

  /** Build (once) and cache the patient baseline snapshot. Never rejects. */
  private ensureBaselineSnapshot(): Promise<PatientBaselineSnapshot | null> {
    if (!this.baselineReasoningEnabled || !this.patientId) {
      return Promise.resolve(null);
    }
    if (this.baselineSnapshot !== undefined) {
      return Promise.resolve(this.baselineSnapshot);
    }
    if (!this.baselineSnapshotPromise) {
      const patientId = this.patientId;
      this.baselineSnapshotPromise = buildPatientBaselineSnapshot(patientId)
        .then((snapshot) => {
          this.baselineSnapshot = snapshot;
          logger.info('Baseline snapshot ready for escalation listener', {
            sessionId: this.sessionId,
            patientId,
            available: !!snapshot,
            recentlyDischarged: snapshot?.recentlyDischarged ?? false,
          });
          return snapshot;
        })
        .catch((error) => {
          logger.warn('Baseline snapshot build failed (continuing without)', {
            sessionId: this.sessionId,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
          this.baselineSnapshot = null;
          return null;
        });
    }
    return this.baselineSnapshotPromise;
  }

  /** Get the snapshot but never block activation longer than `ms`. */
  private async getBaselineSnapshot(ms: number): Promise<PatientBaselineSnapshot | null> {
    if (this.baselineSnapshot !== undefined) {
      return this.baselineSnapshot;
    }
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));
    return Promise.race([this.ensureBaselineSnapshot(), timeout]);
  }

  getState(): EscalationListenerState {
    return {
      detected: !!this.activeEscalation,
      followUpCount: this.activeEscalation?.assistantFollowUpResponses || 0,
      maxFollowUps: this.activeEscalation?.maxAssistantFollowUpResponses || 0,
      shouldEndCall:
        !!this.activeEscalation &&
        this.activeEscalation.assistantFollowUpResponses >=
          this.activeEscalation.maxAssistantFollowUpResponses,
      escalationId: this.activeEscalation?.escalationId,
      promptType: this.activeEscalation?.promptType,
      level: this.activeEscalation?.level,
      reason: this.activeEscalation?.reason,
      patientMessage: this.activeEscalation?.patientMessage,
      source: this.activeEscalation?.source,
    };
  }

  getPromptDirective(): string | undefined {
    if (!this.activeEscalation) {
      // FEATURE_SYMPTOM_CHECK (dark): a symptom check's one-turn directive, set
      // only through setOneTurnDirective or the symptom check gate below.
      if (this.pendingClarification?.directive) {
        return this.pendingClarification.directive;
      }
      if (this.pendingClarification) {
        return [
          '=== CLARIFY BEFORE ESCALATING (ONE TURN) ===',
          'An emergency alert was withheld because nothing the patient said on THIS call supports it. Memory or concern notes are not statements from today.',
          `Ask exactly this question now, warmly: "${this.pendingClarification.question}"`,
          'Never tell the patient they reported a symptom today that they did not say on this call.',
          'Escalate only on what the patient answers now.',
        ].join('\n');
      }
      return undefined;
    }

    const prompt = getEscalationPrompt(this.activeEscalation.promptType);
    const followUpFocus =
      this.activeEscalation.promptType === 'weight-gain-rapid'
        ? weightGainRapidEscalationFollowUpFocus('en')
        : prompt?.followUpQuestions
            .filter((q) => !/what was your weight/i.test(q))
            .slice(0, 2)
            .join(' | ');
    const safetyInstruction =
      this.activeEscalation.level === 'emergency'
        ? this.activeEscalation.assistantFollowUpResponses === 0
          ? 'State clearly that this is urgent and tell the patient to call 911 or go to the emergency room now. Do not soften that instruction.'
          : `The full 9-1-1 instruction was already given — do NOT read it again. Repeat only the short check, calmly, once: "${buildEmergency911Repeat('en')}"`
        : this.activeEscalation.assistantFollowUpResponses === 0
          ? 'Tell the patient this is concerning and that you are alerting the care team now so they can follow up. Then transition into the follow-up question as information that will help the care team understand what changed.'
          : 'Tell the patient that the care team has already been alerted and may reach out soon.';

    return [
      '=== ACTIVE ESCALATION HANDOFF ===',
      this.activeEscalation.assistantFollowUpResponses === 0
        ? 'A separate escalation listener has just alerted the care team for this issue. This is the first patient-facing acknowledgement after that alert.'
        : 'A separate escalation listener has already alerted the care team for this issue.',
      `Escalation level: ${this.activeEscalation.level}`,
      `Escalation type: ${this.activeEscalation.promptType}`,
      `Clinical reason: ${this.activeEscalation.reason}`,
      `Patient statement: "${this.activeEscalation.patientMessage}"`,
      safetyInstruction,
      followUpFocus
        ? `Ask at most one brief follow-up question from this focus area: ${followUpFocus}`
        : 'Ask at most one brief clarifying follow-up question if needed.',
      'Do not call create_escalation again.',
      'Do not say you are still deciding whether to alert the care team.',
      'Keep the response brief, calm, and realtime-friendly.',
    ].join('\n');
  }

  /** Keep a rolling window of what the patient actually said on this call. */
  private recordLiveUserTurns(
    conversationHistory: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
    latestTranscript?: string
  ): void {
    const turns = conversationHistory
      .filter((turn) => turn.role === 'user')
      .map((turn) => turn.content)
      .filter((content): content is string => typeof content === 'string' && !!content.trim());
    const latest = latestTranscript?.trim();
    if (latest && turns[turns.length - 1] !== latest) {
      turns.push(latest);
    }
    this.recentUserTurns = turns.slice(-40);
  }

  async evaluateUserTurn(params: {
    transcript: string;
    conversationHistory: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
    promptPhase?: string;
    /**
     * FEATURE_SYMPTOM_CHECK (dark; absent = today): the words the regex net
     * reads, with the checked symptom mentions removed (the page still quotes
     * the whole turn).
     */
    netTranscript?: string;
    /**
     * FEATURE_SYMPTOM_CHECK (dark; absent = today): the listener model's
     * emergency on a checked symptom with no floor sign returns the one-turn
     * directive that asks the check's question instead of the 9-1-1 handoff.
     */
    symptomCheckGate?: (decision: { promptType: string; level: string }) => string | null;
  }): Promise<EscalationEvaluationResult> {
    const transcript = params.transcript.trim();
    const turnId = ++this.latestTurnId;

    if (!transcript) {
      return {
        turnId,
        shouldEscalate: false,
        source: 'none',
      };
    }

    this.recordLiveUserTurns(params.conversationHistory, transcript);

    if (this.activeEscalation) {
      return {
        turnId,
        shouldEscalate: false,
        source: 'already_active',
        escalationId: this.activeEscalation.escalationId,
        promptType: this.activeEscalation.promptType,
        level: this.activeEscalation.level,
        reason: this.activeEscalation.reason,
        patientMessage: this.activeEscalation.patientMessage,
      };
    }

    if (!this.patientId) {
      const conversationHistory = params.conversationHistory.reduce<ConversationSnapshotTurn[]>(
        (acc, turn) => {
          if (turn.role === 'user' || turn.role === 'assistant') {
            acc.push({
              role: turn.role,
              content: turn.content,
            });
          }

          return acc;
        },
        []
      );

      this.pendingEvaluations.push({
        transcript,
        conversationHistory: conversationHistory.slice(-6),
        promptPhase: params.promptPhase,
      });

      logger.warn('Queued escalation evaluation until patient context is available', {
        callflowEvent: 'voice.escalation.listener_queued',
        sessionId: this.sessionId,
        turnId,
        queueDepth: this.pendingEvaluations.length,
      });

      return {
        turnId,
        shouldEscalate: false,
        source: 'missing_patient_context',
      };
    }

    const automaticCandidate = detectAutoSafetyEscalationFromTranscript(params.netTranscript ?? transcript);
    if (automaticCandidate) {
      return this.activateEscalation(
        turnId,
        automaticCandidate.promptType,
        automaticCandidate.level,
        automaticCandidate.reason,
        params.netTranscript !== undefined ? transcript : automaticCandidate.patientMessage,
        'automatic_safety_fallback'
      );
    }

    if (!this.openaiClient) {
      logger.warn('Escalation listener model evaluation skipped because OpenAI client is unavailable', {
        sessionId: this.sessionId,
        turnId,
      });
      return {
        turnId,
        shouldEscalate: false,
        source: 'none',
      };
    }

    const recentTurns = params.conversationHistory
      .filter((turn) => turn.role === 'user' || turn.role === 'assistant')
      .slice(-6)
      .map((turn) => ({
        role: turn.role,
        content: turn.content.length > 500 ? `${turn.content.substring(0, 497)}...` : turn.content,
      }));

    let decision: ModelEscalationDecision | null = null;

    try {
      const response = await this.openaiClient.chat({
        feature: 'escalation_listener',
        usageContext: { sessionId: this.sessionId, patientId: this.patientId },
        reasoningEffort: resolveLlmModel('escalation_listener').reasoningEffort,
        messages: [
          {
            role: 'system',
            content: this.promptRewrite ? this.promptRewrite(buildEscalationListenerSystemPrompt()) : buildEscalationListenerSystemPrompt(),
          },
          {
            role: 'user',
            content: JSON.stringify({
              promptPhase: params.promptPhase || 'unknown',
              latestTranscript: transcript,
              recentTurns,
            }),
          },
        ],
        maxTokens: 500,
        response_format: { type: 'json_object' },
        jsonSchema: { name: 'escalation_listener_decision', schema: ESCALATION_LISTENER_JSON_SCHEMA },
      });

      const payload = parseJsonObject(response.message.content);
      if (payload) {
        decision = {
          shouldEscalate: payload.shouldEscalate === true,
          promptType: typeof payload.promptType === 'string' ? payload.promptType : null,
          level:
            payload.level === 'moderate' ||
            payload.level === 'urgent' ||
            payload.level === 'emergency'
              ? payload.level
              : null,
          reason: typeof payload.reason === 'string' ? payload.reason : null,
          confidence: clampConfidence(payload.confidence),
        };
      }
    } catch (error) {
      logger.error('Escalation listener model evaluation failed', error, {
        sessionId: this.sessionId,
        turnId,
      });
      return {
        turnId,
        shouldEscalate: false,
        source: 'none',
      };
    }

    if (turnId !== this.latestTurnId && !this.activeEscalation) {
      logger.info('Ignoring stale escalation listener result', {
        sessionId: this.sessionId,
        turnId,
        latestTurnId: this.latestTurnId,
      });
      return {
        turnId,
        shouldEscalate: false,
        source: 'stale',
      };
    }

    if (
      !decision?.shouldEscalate ||
      !decision.promptType ||
      !decision.level ||
      !decision.reason
    ) {
      return {
        turnId,
        shouldEscalate: false,
        source: 'none',
      };
    }

    const checkDirective = params.symptomCheckGate?.({ promptType: decision.promptType, level: decision.level }) ?? null;
    if (checkDirective) {
      this.pendingClarification = { promptType: decision.promptType, question: '', directive: checkDirective };
      this.emit('state_changed', this.getState());
      return {
        turnId,
        shouldEscalate: false,
        source: 'symptom_check',
        promptType: decision.promptType,
        level: decision.level,
      };
    }

    return this.activateEscalation(
      turnId,
      decision.promptType,
      decision.level,
      decision.reason,
      transcript,
      'listener_model'
    );
  }

  /**
   * FEATURE_SYMPTOM_CHECK (dark): a one-turn directive for the next reply (the
   * symptom check's nudge on the listener paths). Cleared like the
   * live-evidence clarification, once Heather has spoken. False while an
   * escalation handoff owns the directive.
   */
  /** FEATURE_SYMPTOM_CHECK (dark): the active conversation's fixes to this prompt; unset = today's prompt. */
  private promptRewrite?: (prompt: string) => string;
  setPromptRewrite(rewrite: ((prompt: string) => string) | undefined): void {
    this.promptRewrite = rewrite;
  }

  setOneTurnDirective(directive: string): boolean {
    if (this.activeEscalation || this.pendingClarification) return false;
    this.pendingClarification = { promptType: 'symptom-check', question: '', directive };
    this.emit('state_changed', this.getState());
    return true;
  }

  async handleAssistantRequestedEscalation(
    functionArgs: string | object,
    assistantResponseText?: string
  ): Promise<string | NeedsLiveEvidenceToolResult> {
    const args =
      typeof functionArgs === 'string' ? JSON.parse(functionArgs) : { ...(functionArgs as object) };

    if (
      !args ||
      typeof args !== 'object' ||
      typeof (args as { promptType?: unknown }).promptType !== 'string' ||
      typeof (args as { level?: unknown }).level !== 'string' ||
      typeof (args as { reason?: unknown }).reason !== 'string'
    ) {
      throw new Error('Invalid create_escalation arguments for escalation listener');
    }

    const typedArgs = args as {
      promptType: string;
      level: EscalationLevel;
      reason: string;
      patientMessage?: string;
    };

    const result = await this.activateEscalation(
      ++this.latestTurnId,
      typedArgs.promptType,
      typedArgs.level,
      typedArgs.reason,
      typedArgs.patientMessage || '',
      'assistant_tool_call',
      assistantResponseText
    );

    // Live-evidence gate: no row was created — hand the model the question to
    // ask instead of a bare failure, so it never reads the 9-1-1 script.
    if (result.source === 'needs_live_evidence') {
      return {
        status: 'needs_live_evidence',
        escalationId: null,
        level: 'urgent',
        promptType: typedArgs.promptType,
        speakToPatient: result.clarificationQuestion || liveEvidenceProbeQuestion(typedArgs.promptType),
        reasonForHeather: NEEDS_LIVE_EVIDENCE_REASON_FOR_HEATHER,
      };
    }

    if (!result.escalationId) {
      throw new Error('Escalation listener failed to create escalation');
    }

    return result.escalationId;
  }

  observeAssistantTurn(text: string) {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }

    // The clarification directive is one-turn: once Heather has spoken after a
    // live-evidence rejection, drop it so the session config stops carrying it.
    if (!this.activeEscalation && this.pendingClarification) {
      this.pendingClarification = undefined;
      this.emit('state_changed', this.getState());
    }

    if (!this.activeEscalation && didAssistantPromiseEscalation(trimmed)) {
      this.emit('guardrail_warning', {
        sessionId: this.sessionId,
        reason: 'Assistant promised care-team escalation without an active listener escalation',
        text: trimmed,
      });
    }

    if (!this.activeEscalation) {
      return;
    }

    this.activeEscalation.assistantFollowUpResponses += 1;
    const state = this.getState();
    this.emit('state_changed', state);

    logger.info('Escalation follow-up response observed', {
      sessionId: this.sessionId,
      escalationId: this.activeEscalation.escalationId,
      followUpCount: this.activeEscalation.assistantFollowUpResponses,
      maxFollowUps: this.activeEscalation.maxAssistantFollowUpResponses,
    });

    if (
      this.activeEscalation.assistantFollowUpResponses >=
      this.activeEscalation.maxAssistantFollowUpResponses
    ) {
      this.emit('escalation_complete', state);
    }
  }

  private async activateEscalation(
    turnId: number,
    promptType: string,
    level: EscalationLevel,
    reason: string,
    patientMessage: string,
    source: EscalationSource,
    assistantResponseText?: string
  ): Promise<EscalationEvaluationResult> {
    if (this.activeEscalation || this.activationInFlight) {
      const existing = this.activeEscalation;
      return {
        turnId,
        shouldEscalate: false,
        source: 'already_active',
        escalationId: existing?.escalationId,
        promptType: existing?.promptType,
        level: existing?.level,
        reason: existing?.reason,
        patientMessage: existing?.patientMessage,
      };
    }

    if (!this.patientId) {
      return {
        turnId,
        shouldEscalate: false,
        source: 'missing_patient_context',
      };
    }

    // Baseline reasoning: classify the finding against the patient's baseline,
    // suppress stable-at-baseline noise (model-listener path only), and raise the
    // level when symptoms cluster or the patient was recently discharged.
    let finalLevel = level;
    let finalReason = reason;
    if (this.baselineReasoningEnabled) {
      try {
        const snapshot = await this.getBaselineSnapshot(BASELINE_SNAPSHOT_WAIT_MS);
        const adjusted = adjustEscalationForBaseline({
          promptType,
          level,
          reason,
          transcript: patientMessage,
          snapshot,
          allowSuppress: source === 'listener_model',
        });
        if (adjusted.suppress) {
          logger.info('Baseline reasoning suppressed stable-at-baseline escalation', {
            callflowEvent: 'voice.escalation.baseline_suppressed',
            sessionId: this.sessionId,
            turnId,
            promptType,
            source,
            status: adjusted.status,
          });
          return { turnId, shouldEscalate: false, source: 'none' };
        }
        if (adjusted.level !== level) {
          logger.info('Baseline reasoning adjusted escalation level', {
            sessionId: this.sessionId,
            promptType,
            from: level,
            to: adjusted.level,
            clusterCount: adjusted.clusterCount,
            status: adjusted.status,
          });
        }
        finalLevel = adjusted.level;
        finalReason = adjusted.reason;
      } catch (error) {
        logger.warn('Baseline reasoning failed (escalating without adjustment)', {
          sessionId: this.sessionId,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    // Live-evidence gate (2026-08-20): a 9-1-1 handoff requires a patient
    // utterance on THIS call that carries the finding. Memory/concern text can
    // never supply it. Applied whenever we have live turns to check against;
    // on failure, downgrade to a one-turn clarification directive instead of
    // the 911 handoff.
    if (
      finalLevel === 'emergency' &&
      this.recentUserTurns.length > 0 &&
      !emergencyEvidenceInLiveTurns(patientMessage, this.recentUserTurns)
    ) {
      const question = liveEvidenceProbeQuestion(promptType);
      this.pendingClarification = { promptType, question };
      logger.warn('Emergency escalation rejected: no live evidence on this call', {
        callflowEvent: 'voice.escalation.emergency_rejected_no_live_evidence',
        sessionId: this.sessionId,
        patientId: this.patientId,
        transcriptId: this.transcriptId,
        turnId,
        promptType,
        source,
        patientMessage,
      });
      this.emit('state_changed', this.getState());
      return {
        turnId,
        shouldEscalate: false,
        source: 'needs_live_evidence',
        promptType,
        reason: NEEDS_LIVE_EVIDENCE_REASON_FOR_HEATHER,
        patientMessage,
        clarificationQuestion: question,
      };
    }

    this.activationInFlight = true;
    let escalationId: string;
    try {
      escalationId = await processEscalationToolCall(
        this.patientId,
        this.transcriptId,
        {
          promptType,
          level: finalLevel,
          reason: finalReason,
          patientMessage,
        },
        assistantResponseText ||
          `Escalation created by dedicated escalation listener (${source}) for realtime session ${this.sessionId}.`,
        {
          raisedBy:
            source === 'automatic_safety_fallback'
              ? 'listener_regex'
              : source === 'listener_model'
                ? 'listener_model'
                : 'heather_tool',
        }
      );
    } catch (err) {
      this.activationInFlight = false;
      throw err;
    }

    this.pendingClarification = undefined;
    this.activeEscalation = {
      escalationId,
      promptType,
      level: finalLevel,
      reason: finalReason,
      patientMessage,
      source,
      assistantFollowUpResponses: 0,
      maxAssistantFollowUpResponses: this.maxAssistantFollowUpResponses,
      activatedAt: Date.now(),
    };

    const state = this.getState();

    logger.warn('Escalation listener activated escalation', {
      callflowEvent: 'voice.escalation.activated',
      sessionId: this.sessionId,
      turnId,
      escalationId,
      promptType,
      level: finalLevel,
      source,
    });

    this.emit('escalation_activated', {
      ...state,
      turnId,
    });
    this.emit('state_changed', state);

    return {
      turnId,
      shouldEscalate: true,
      source,
      escalationId,
      promptType,
      level: finalLevel,
      reason: finalReason,
      patientMessage,
    };
  }
}
