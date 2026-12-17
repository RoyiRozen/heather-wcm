/**
 * Jev second reader — runner. Side effects live here, nowhere else.
 *
 * Callers fire and forget: `void getSecondReaderRunner().observe…().catch(log)`.
 * Nothing in this file may add latency to Heather's reply, throw into a request
 * handler, or block a Twilio webhook response, so every public method resolves
 * even when the client, the database or the chokepoint fails.
 *
 * - `off`    — returns immediately: no client, no network call, no row.
 * - `shadow` — one `second_reader_decisions` row per turn; nothing else.
 * - `live`   — shadow PLUS `auto_red` creates an `emergency` escalation through
 *              `processEscalationToolCall` (dedup, paging, SLA and the
 *              live-evidence gate all stay there). YELLOW never pages.
 *
 * Turn text is never logged and never stored; rows carry a sha256 of the turn.
 */

import { createHash } from 'crypto';
import { createLogger } from '../../common/src/logger';
import {
  SystemOneTimeoutError,
  createTypeSafeClient,
  type SystemOneAnswer,
  type SystemOneClient,
} from '../../common/src/typesafe-client';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { secondReaderRepository } from '../../storage/src/repositories/second-reader-repository';
import type { NewSecondReaderDecisionRow } from '../../storage/src/schema';
import type { CreateEscalationToolResult } from './escalation-prompts';
import { processEscalationToolCall } from './escalation-detector';
import {
  SECOND_READER_CONFIG_VERSION,
  areSecondReaderAssistantTurnsEnabled,
  buildAssistantTurnQuestions,
  buildAssistantTurnState,
  buildPatientTurnQuestions,
  buildPatientTurnState,
  decideAssistantTurn,
  decidePatientTurn,
  getPatientTurnSkipReason,
  getSecondReaderMode,
  getSecondReaderModel,
  getSecondReaderThresholds,
  getSecondReaderTimeoutMs,
  headlineProbabilities,
  normalizeSecondReaderLanguage,
  type PatientTurnDecisionContext,
  type SecondReaderChannel,
  type SecondReaderTurn,
} from './second-reader';

const logger = createLogger('second-reader');

interface TurnIds {
  patientId?: string;
  transcriptId?: string;
  conversationId?: string;
  channel: SecondReaderChannel;
  language?: string;
}

export interface ObservePatientTurnInput extends TurnIds {
  promptPhase?: string;
  latestTurn: string;
  recentTurns: SecondReaderTurn[];
  /** The patient's turns on THIS call/thread, for the chokepoint's live-evidence gate. */
  livePatientTurns: string[];
  hasActiveEscalation: boolean;
  baseline?: { recentlyDischarged: boolean; hasBaselineWeight: boolean };
  /** What the primary system did with this turn; resolved after the row exists, never on the hot path. */
  primaryOutcome?: () => Promise<unknown>;
}

export interface ObserveAssistantTurnInput extends TurnIds {
  text: string;
  previousPatientTurn?: string;
}

export interface SecondReaderRunner {
  observePatientTurn(input: ObservePatientTurnInput): Promise<void>;
  observeAssistantTurn(input: ObserveAssistantTurnInput): Promise<void>;
}

export interface SecondReaderStore {
  create(data: NewSecondReaderDecisionRow): Promise<{ id: string }>;
  attachPrimaryOutcome(id: string, outcome: unknown): Promise<void>;
}

type EscalateFn = (
  patientId: string,
  transcriptId: string | undefined,
  args: { promptType: string; level: 'emergency'; reason: string; patientMessage: string },
  aiResponse: string,
  options: { returnDetailed: true; livePatientTurns: string[] }
) => Promise<CreateEscalationToolResult>;

export interface SecondReaderRunnerDeps {
  client?: SystemOneClient;
  now?: () => Date;
  /** Test seams; production uses the real repository and the real chokepoint. */
  store?: SecondReaderStore;
  escalate?: EscalateFn;
  resolvePatientLanguage?: (patientId: string) => Promise<string | undefined>;
}

/** Stored on the row and skipped when the turn's language cannot be established. */
const UNKNOWN_LANGUAGE = 'und';
const LANGUAGE_CACHE_MAX = 500;

function hashTurn(text: string): string {
  return createHash('sha256').update(text ?? '', 'utf8').digest('hex');
}

/** Probabilities only: drop the score legend (criteria text) before storing. */
function probabilitiesOnly(answers: Record<string, SystemOneAnswer>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(answers).map(([key, answer]) => {
      if (answer.type === 'noul') return [key, { noul: answer.noul }];
      if (answer.type === 'choice') {
        return [key, { choice: answer.choice, probabilities: answer.probabilities, confidence: answer.confidence }];
      }
      return [key, { score: answer.score, probabilities: answer.probabilities, confidence: answer.confidence }];
    })
  );
}

function errorLabel(error: unknown): string {
  // Client errors never contain the state; keep the label short all the same.
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 200);
  return 'unknown error';
}

let missingKeyWarned = false;

function createRunner(deps: SecondReaderRunnerDeps = {}): SecondReaderRunner {
  const store: SecondReaderStore = deps.store ?? secondReaderRepository;
  const escalate: EscalateFn = deps.escalate ?? processEscalationToolCall;
  const now = deps.now ?? (() => new Date());
  const resolvePatientLanguage =
    deps.resolvePatientLanguage ??
    (async (patientId: string) => (await patientRepository.findById(patientId))?.language ?? undefined);
  const languageCache = new Map<string, string>();
  let lazyClient: SystemOneClient | null | undefined = deps.client;

  /**
   * Voice sessions do not carry the patient's language, so it is read off the
   * patient record (cached). Fail closed: a turn whose language cannot be
   * established is skipped, never sent. English-only is a compliance and
   * accuracy boundary, not a default to guess at.
   */
  async function resolveLanguage(input: TurnIds): Promise<string> {
    if (input.language && input.language.trim()) return input.language;
    if (!input.patientId) return UNKNOWN_LANGUAGE;
    const cached = languageCache.get(input.patientId);
    if (cached) return cached;
    try {
      const language = (await resolvePatientLanguage(input.patientId)) || UNKNOWN_LANGUAGE;
      if (languageCache.size >= LANGUAGE_CACHE_MAX) languageCache.clear();
      if (language !== UNKNOWN_LANGUAGE) languageCache.set(input.patientId, language);
      return language;
    } catch (error) {
      logger.error('Second reader could not read the patient language; turn will be skipped', error, {
        patientId: input.patientId,
      });
      return UNKNOWN_LANGUAGE;
    }
  }

  /** Built once, on the first turn that needs it. `null` = no key, behave as off. */
  function getClient(): SystemOneClient | null {
    if (lazyClient !== undefined) return lazyClient;
    const apiKey = (process.env.TYPESAFE_API_KEY ?? '').trim();
    if (!apiKey) {
      if (!missingKeyWarned) {
        missingKeyWarned = true;
        logger.warn('SECOND_READER_MODE is on but TYPESAFE_API_KEY is not set; second reader behaves as off', {
          callflowEvent: 'second_reader.missing_key',
        });
      }
      lazyClient = null;
      return null;
    }
    lazyClient = createTypeSafeClient({
      apiKey,
      model: getSecondReaderModel(),
      baseUrl: (process.env.SECOND_READER_BASE_URL ?? '').trim() || undefined,
    });
    return lazyClient;
  }

  async function writeRow(row: NewSecondReaderDecisionRow): Promise<string | null> {
    try {
      const created = await store.create({ ...row, createdAt: now() });
      return created.id;
    } catch (error) {
      logger.error('Second reader row write failed', error, {
        callflowEvent: 'second_reader.row_failed',
        transcriptId: row.transcriptId,
        turnRole: row.turnRole,
      });
      return null;
    }
  }

  function baseRow(
    input: TurnIds,
    turnRole: 'patient' | 'assistant',
    text: string,
    mode: 'shadow' | 'live'
  ): Omit<NewSecondReaderDecisionRow, 'status' | 'decision'> {
    return {
      patientId: input.patientId ?? null,
      transcriptId: input.transcriptId ?? null,
      conversationId: input.conversationId ?? null,
      channel: input.channel,
      turnRole,
      turnHash: hashTurn(text),
      language: normalizeSecondReaderLanguage(input.language),
      mode,
      configVersion: SECOND_READER_CONFIG_VERSION,
    };
  }

  async function observePatientTurn(input: ObservePatientTurnInput): Promise<void> {
    try {
      const mode = getSecondReaderMode();
      if (mode === 'off') return;
      const client = getClient();
      if (!client) return;

      const language = await resolveLanguage(input);
      const context: PatientTurnDecisionContext = {
        mode,
        channel: input.channel,
        language,
        latestTurn: input.latestTurn,
        hasActiveEscalation: input.hasActiveEscalation,
      };
      const row = baseRow({ ...input, language }, 'patient', input.latestTurn, mode);

      // Skips are decided before any network call: a skipped turn never leaves the process.
      const skip = getPatientTurnSkipReason(context);
      // A channel that is not enabled is off for that channel: dark, no row.
      if (skip === 'channel') return;
      if (skip) {
        await writeRow({ ...row, status: 'skipped', decision: { action: 'skipped', why: skip } });
        return;
      }

      const { state, injectionFlagged } = buildPatientTurnState({
        latestTurn: input.latestTurn,
        recentTurns: input.recentTurns,
        channel: input.channel,
        promptPhase: input.promptPhase,
        baseline: input.baseline,
      });

      let response;
      try {
        response = await client.evaluate({
          state,
          questions: buildPatientTurnQuestions(),
          timeoutMs: getSecondReaderTimeoutMs(),
        });
      } catch (error) {
        const timedOut = error instanceof SystemOneTimeoutError;
        logger.warn(timedOut ? 'Second reader timed out' : 'Second reader request failed', {
          callflowEvent: timedOut ? 'second_reader.timeout' : 'second_reader.error',
          transcriptId: input.transcriptId,
          channel: input.channel,
          error: errorLabel(error),
        });
        await writeRow({
          ...row,
          status: timedOut ? 'timeout' : 'error',
          decision: timedOut ? { action: 'none' } : { action: 'none', error: errorLabel(error) },
        });
        return;
      }

      const decision = decidePatientTurn(response.answers, getSecondReaderThresholds(), {
        ...context,
        model: response.model,
      });
      const headline = headlineProbabilities(response.answers);
      logger.info('Second reader decision', {
        callflowEvent: 'second_reader.decision',
        patientId: input.patientId,
        transcriptId: input.transcriptId,
        conversationId: input.conversationId,
        channel: input.channel,
        mode,
        action: decision.action,
        latencyMs: response.latencyMs,
        model: response.model,
        ...headline,
      });

      let escalationId: string | null = null;
      let liveResult: string | undefined;
      if (mode === 'live' && decision.action === 'auto_red') {
        if (!input.patientId) {
          liveResult = 'no_patient_id';
          logger.warn('Second reader auto_red has no patientId; nothing paged', {
            callflowEvent: 'second_reader.auto_red_unroutable',
            transcriptId: input.transcriptId,
          });
        } else {
          try {
            const result = await escalate(
              input.patientId,
              input.transcriptId,
              {
                promptType: decision.promptType,
                level: 'emergency',
                reason: decision.reason,
                patientMessage: input.latestTurn,
              },
              '',
              { returnDetailed: true, livePatientTurns: input.livePatientTurns }
            );
            escalationId = result.escalationId;
            liveResult = result.status;
            logger.warn('Second reader paged the care team', {
              callflowEvent: 'second_reader.auto_red',
              patientId: input.patientId,
              transcriptId: input.transcriptId,
              escalationId,
              promptType: decision.promptType,
              chokepointStatus: result.status,
              ...headline,
            });
          } catch (error) {
            liveResult = 'chokepoint_error';
            logger.error('Second reader auto_red failed inside the escalation chokepoint', error, {
              callflowEvent: 'second_reader.auto_red_failed',
              patientId: input.patientId,
              transcriptId: input.transcriptId,
            });
          }
        }
      }
      // TODO(second-reader): `review_yellow` should land in the admin review queue, but
      // conversation_audit_findings.run_id is NOT NULL and a run is unique per transcript, so a
      // finding cannot be added without taking the post-call audit's run slot. Until the queue
      // accepts run-less findings, the decision row is the review item (see report:second-reader).

      const rowId = await writeRow({
        ...row,
        status: 'ok',
        model: response.model.slice(0, 40),
        latencyMs: response.latencyMs,
        inputTokens: response.usage.input_tokens,
        answers: probabilitiesOnly(response.answers),
        decision: {
          ...decision,
          ...(injectionFlagged ? { injectionFlagged: true } : {}),
          ...(liveResult ? { liveResult } : {}),
        },
        escalationId,
      });

      if (rowId && input.primaryOutcome) {
        try {
          await store.attachPrimaryOutcome(rowId, await input.primaryOutcome());
        } catch (error) {
          logger.error('Second reader primary outcome attach failed', error, { rowId });
        }
      }
    } catch (error) {
      logger.error('Second reader patient turn failed', error, {
        callflowEvent: 'second_reader.unexpected',
        transcriptId: input.transcriptId,
      });
    }
  }

  async function observeAssistantTurn(input: ObserveAssistantTurnInput): Promise<void> {
    try {
      const mode = getSecondReaderMode();
      if (mode === 'off' || !areSecondReaderAssistantTurnsEnabled()) return;
      const client = getClient();
      if (!client) return;

      const language = await resolveLanguage(input);
      const row = baseRow({ ...input, language }, 'assistant', input.text, mode);
      const skip = getPatientTurnSkipReason({
        mode,
        channel: input.channel,
        language,
        latestTurn: input.text,
        hasActiveEscalation: false,
      });
      if (skip === 'channel') return;
      if (skip) {
        await writeRow({ ...row, status: 'skipped', decision: { action: 'skipped', why: skip } });
        return;
      }

      let response;
      try {
        response = await client.evaluate({
          state: buildAssistantTurnState({
            text: input.text,
            previousPatientTurn: input.previousPatientTurn,
            channel: input.channel,
          }),
          questions: buildAssistantTurnQuestions(),
          timeoutMs: getSecondReaderTimeoutMs(),
        });
      } catch (error) {
        const timedOut = error instanceof SystemOneTimeoutError;
        logger.warn(timedOut ? 'Second reader timed out' : 'Second reader request failed', {
          callflowEvent: timedOut ? 'second_reader.timeout' : 'second_reader.error',
          transcriptId: input.transcriptId,
          channel: input.channel,
          turnRole: 'assistant',
          error: errorLabel(error),
        });
        await writeRow({
          ...row,
          status: timedOut ? 'timeout' : 'error',
          decision: timedOut ? {} : { error: errorLabel(error) },
        });
        return;
      }

      const flags = decideAssistantTurn(response.answers, getSecondReaderThresholds());
      // Assistant-turn flags never create anything. A direct 9-1-1 instruction with no
      // care-team alert is the one worth finding fast in `npm run logs:query`.
      if (flags.told911Now && !flags.promisedCareTeamAlert) {
        logger.warn('Second reader: Heather gave a direct 9-1-1 instruction without a care-team alert', {
          callflowEvent: 'second_reader.unpaged_911',
          patientId: input.patientId,
          transcriptId: input.transcriptId,
          conversationId: input.conversationId,
          channel: input.channel,
        });
      }
      await writeRow({
        ...row,
        status: 'ok',
        model: response.model.slice(0, 40),
        latencyMs: response.latencyMs,
        inputTokens: response.usage.input_tokens,
        answers: probabilitiesOnly(response.answers),
        decision: { ...flags },
      });
    } catch (error) {
      logger.error('Second reader assistant turn failed', error, {
        callflowEvent: 'second_reader.unexpected',
        transcriptId: input.transcriptId,
      });
    }
  }

  return { observePatientTurn, observeAssistantTurn };
}

let sharedRunner: SecondReaderRunner | null = null;

/** No deps → the process-wide runner. With deps (tests, the sim) → a fresh, isolated one. */
export function getSecondReaderRunner(deps?: SecondReaderRunnerDeps): SecondReaderRunner {
  if (deps) return createRunner(deps);
  if (!sharedRunner) sharedRunner = createRunner();
  return sharedRunner;
}
