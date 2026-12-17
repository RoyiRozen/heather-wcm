import { EventEmitter } from 'events';
import { createLogger } from '../../../../packages/common/src/logger';
import { OpenAIClient, type ChatOptions } from '../../../../packages/models/src/openai-client';
import { processCareTeamSummaryToolCall } from '../../../../packages/triage/src/escalation-detector';
import type { ConversationTurn } from './streamRouter';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

const logger = createLogger('background-action-agent');

const BACKGROUND_ACTION_MODEL = resolveLlmModel('session_end_summary').model;

// gpt-5.x spends completion tokens on reasoning before it writes any visible
// text. With the old 300/400 ceilings the reasoning alone used the whole budget
// (finishReason 'length', empty content) and JSON.parse('') threw "Unexpected
// end of JSON input" after every call. Give the model room and ask for low
// effort, as care-documentation and the teach-back scorer already do. The
// ceiling is not a length target: the prompts still ask for a short object.
export const BACKGROUND_ACTION_MAX_COMPLETION_TOKENS = 2000;
export const BACKGROUND_ACTION_REASONING_EFFORT = resolveLlmModel('session_end_summary').reasoningEffort;
/** First try plus one retry when the model returns no usable JSON. */
export const BACKGROUND_ACTION_JSON_ATTEMPTS = 2;

type BackgroundJsonRequestKind = 'session_end_summary';

export interface BackgroundActionAgentOptions {
  patientId?: string;
  /**
   * True once Heather's own send_care_team_summary tool call went through in
   * this session (the live call path sets it; see
   * LLMStreamRouter.hasCareTeamSummaryBeenSent). When it is true the
   * session-end fallback summary is skipped instead of generating a duplicate.
   */
  careTeamSummarySentByTool?: () => boolean;
}

interface BackgroundActions {
  sendSummary?: {
    confirmationStatus: string;
    visitOrLabType: string;
    summaryNotes?: string;
    keyNewInfo?: string;
    tasksForTeam?: Array<{ task: string; owner: string; priority?: string }>;
  };
}

// The per-turn "analysis" call is gone (LLM cost plan 2026-09-29, W1). Its
// prompt had one field, marked "never generate this during regular turns", so
// ~25 gpt-5.6-sol calls per call could only return {}; and if one ever did
// return a summary mid-call it would have sent the care team an early one.
// The session-end fallback below is the only background model call.

const SESSION_END_SUMMARY_PROMPT = `You are a background recorder summarizing a completed cardiac care companion call. Based on the conversation history, generate a care team summary JSON object with these fields:

{
  "confirmationStatus": "confirmed" | "cancelled" | "rescheduled" | "no_contact" | "voicemail_left" | "not_applicable",
  "visitOrLabType": "home_visit" | "lab_order" | "follow_up" | "medication_check" | "other",
  "summaryNotes": "brief narrative of the conversation outcome",
  "keyNewInfo": "any new symptoms, weight changes, concerns, or falls shared (empty string if none)",
  "tasksForTeam": [{ "task": string, "owner": "nurse"|"care_manager"|"provider"|"scheduler"|"unassigned", "priority": "normal"|"high"|"urgent"|"low" }]
}

Scheduling rules:
- Use confirmationStatus "confirmed" only when the patient explicitly agreed to a specific next contact (visit, lab, or callback with agreed timing).
- Use confirmationStatus "not_applicable" and visitOrLabType "other" for routine check-ins with no scheduling confirmation, including when a next call was offered and the patient declined or said to call only if needed.
- Never use "confirmed" to mean the call ended successfully.

Be concise. Base everything strictly on the conversation content.`;

export class BackgroundActionAgent extends EventEmitter {
  private sessionId: string;
  private patientId?: string;
  private openaiClient: OpenAIClient | null;
  private actionQueue: Promise<void>;

  private careTeamSummarySent = false;
  private readonly careTeamSummarySentByTool?: () => boolean;

  constructor(sessionId: string, options: BackgroundActionAgentOptions) {
    super();
    this.sessionId = sessionId;
    this.patientId = options.patientId;
    this.careTeamSummarySentByTool = options.careTeamSummarySentByTool;
    this.actionQueue = Promise.resolve();
    this.openaiClient = process.env.OPENAI_API_KEY
      ? new OpenAIClient(process.env.OPENAI_API_KEY, BACKGROUND_ACTION_MODEL)
      : null;

    logger.info('Background action agent initialized', {
      sessionId,
      patientId: this.patientId,
      hasClient: !!this.openaiClient,
    });
  }

  setPatientId(patientId: string): void {
    this.patientId = patientId;
  }

  onSessionEnd(history: ConversationTurn[]): void {
    this.enqueue('session_end', () => this.ensureCareTeamSummary(history));
  }

  private enqueue(reason: string, fn: () => Promise<void>): void {
    this.actionQueue = this.actionQueue.then(fn).catch((err) => {
      logger.error('Background action failed', err, { sessionId: this.sessionId, reason });
    });
  }

  private async ensureCareTeamSummary(history: ConversationTurn[]): Promise<void> {
    if (this.careTeamSummarySent || !this.openaiClient || !this.patientId) return;
    if (this.wasCareTeamSummarySentByTool()) {
      logger.info('Session-end care team summary skipped: already sent by send_care_team_summary', {
        sessionId: this.sessionId,
        patientId: this.patientId,
      });
      return;
    }

    const conversation = history
      .filter((t) => t.role !== 'system')
      .map((t) => `${t.role}: ${t.content.substring(0, 500)}`)
      .join('\n');

    let parsed: unknown;
    try {
      parsed = await this.requestJsonObject('session_end_summary', [
        { role: 'system', content: SESSION_END_SUMMARY_PROMPT },
        { role: 'user', content: conversation },
      ]);
    } catch (err) {
      logger.error('Session-end care team summary generation failed', err, {
        sessionId: this.sessionId,
      });
      return;
    }
    // undefined = no usable JSON after the retry (already logged).
    if (parsed === undefined) return;

    const summaryArgs = parsed as BackgroundActions['sendSummary'];
    if (summaryArgs) {
      await this.executeActions({ sendSummary: summaryArgs });
    }
  }

  private wasCareTeamSummarySentByTool(): boolean {
    return this.careTeamSummarySentByTool?.() === true;
  }

  /**
   * One JSON-mode completion with an empty-content guard. Empty/whitespace or
   * unparseable content is retried once; if the retry is no better, a warning
   * with ids only (never the content) is logged and `undefined` is returned so
   * the caller skips quietly. Errors from the client itself still throw.
   */
  private async requestJsonObject(
    kind: BackgroundJsonRequestKind,
    messages: ChatOptions['messages'],
    logContext: Record<string, unknown> = {}
  ): Promise<unknown> {
    const client = this.openaiClient;
    if (!client) return undefined;

    let failure: 'empty_content' | 'invalid_json' = 'empty_content';
    let finishReason: string | undefined;
    for (let attempt = 1; attempt <= BACKGROUND_ACTION_JSON_ATTEMPTS; attempt += 1) {
      const response = await client.chat({
        feature: kind,
        usageContext: { sessionId: this.sessionId, patientId: this.patientId },
        messages,
        maxTokens: BACKGROUND_ACTION_MAX_COMPLETION_TOKENS,
        reasoningEffort: BACKGROUND_ACTION_REASONING_EFFORT,
        temperature: 0,
        response_format: { type: 'json_object' },
      });
      finishReason = response.finishReason;
      const content = response.message.content;
      if (typeof content !== 'string' || content.trim() === '') {
        failure = 'empty_content';
        continue;
      }
      try {
        return JSON.parse(content);
      } catch {
        failure = 'invalid_json';
      }
    }

    logger.warn('Background action model returned no usable JSON; skipped', {
      sessionId: this.sessionId,
      patientId: this.patientId,
      kind,
      failure,
      finishReason,
      attempts: BACKGROUND_ACTION_JSON_ATTEMPTS,
      ...logContext,
    });
    return undefined;
  }

  private async executeActions(actions: BackgroundActions): Promise<void> {
    if (!this.patientId) return;
    if (actions.sendSummary && !this.careTeamSummarySent) {
      // Heather's own send_care_team_summary may have landed while this one
      // was generating; never send a second summary for the same call.
      if (this.wasCareTeamSummarySentByTool()) {
        logger.info('Background care team summary dropped: already sent by send_care_team_summary', {
          sessionId: this.sessionId,
          patientId: this.patientId,
        });
        return;
      }
      try {
        await processCareTeamSummaryToolCall(this.patientId, actions.sendSummary);
        this.careTeamSummarySent = true;
        logger.info('Background agent sent care team summary', { sessionId: this.sessionId });
      } catch (err) {
        logger.error('Background care team summary failed', err, { sessionId: this.sessionId });
      }
    }
  }
}
