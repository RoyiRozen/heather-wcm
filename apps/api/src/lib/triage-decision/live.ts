/**
 * The live path (step 3): the triage decision chooses what Heather's ED
 * symptom tool answers. Floor, then the baseline question, then the model
 * under the ceiling (packages/triage/src/triage-decision/decide.ts). One row
 * per answer goes to triage_decisions with mode "live" (not awaited).
 */
import { createHash } from 'node:crypto';

import { createLogger } from '../../../../../packages/common/src/logger';
import { loadWhereToGoConfig } from '../../../../../packages/triage/src/where-to-go/config';
import type { WhereToGoConfig, WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import { buildTriageContext, factsFromAssessArgs } from '../../../../../packages/triage/src/triage-decision/context';
import { decideTriage, factsText, verifyProposal, type FloorNet, type RequiredQuestionKey } from '../../../../../packages/triage/src/triage-decision/decide';
import { brockFloorNet } from '../../../../../packages/triage/src/triage-decision/floor';
import { askingInstruction, instructionFor } from '../../../../../packages/triage/src/triage-decision/lines';
import { triagePromptVersion } from '../../../../../packages/triage/src/triage-decision/prompt';
import type { TriageDecision, TriageFacts, TriageSign } from '../../../../../packages/triage/src/triage-decision/types';
import type { NewTriageDecisionRow } from '../../../../../packages/storage/src/schema';
import { proposeTriage, type ProposeResult } from './propose';
import { writeTriageDecisionRow } from './shadow';
import { TRIAGE_RETRY_AFTER_TIMEOUT_MS, triageDecisionTimeoutMs, triageLiveBudgetMs } from './settings';

const logger = createLogger('triage-decision');

export interface TriageLiveInput {
  args: Record<string, unknown>;
  /** What today's logic would have decided for the same words, for the comparison row. */
  todayTier: string | null;
  patientId: string | null;
  transcriptId?: string | null;
  channel: 'voice' | 'sms' | 'web';
  whereToGo?: WhereToGoConversation;
  /**
   * Today's logic produced an answer for these words, so a model OUTAGE
   * (timeout, error, no key) can fall back to it instead of "unsure". Royi,
   * 2026-11-22: an outage must never be worse than today. A model that answers
   * with something unusable is still "a clinician reviews today".
   */
  canFallBack?: boolean;
  /**
   * Brock's RED and YELLOW items for this patient's conditions (brock-flags.ts).
   * Present = Brock decides urgency: only his RED items may carry a 911.
   */
  brock?: { red: TriageSign[]; yellow: TriageSign[] } | null;
  /**
   * Nov 30, 2026 (Purnjay: "Heather should already be asking the questions"):
   * Brock's questions for the patient's conditions. Before Nov 22 Heather asked
   * the ones that fit (2 to 4) before any decision; the live decision dropped
   * them. On a call they are asked once, after the two baseline questions and
   * before the model decides (never when the floor or Brock's rule already
   * decided).
   */
  conditionQuestions?: string[];
  /** This symptom's condition questions were already handed to Heather on this call. */
  conditionQuestionsAsked?: boolean;
}

/** Brock's questions the decision already asks, or that are not about the symptom. */
const NOT_A_PROBE = /\bright now\b|at this moment|\bcompare|follow-up appointment|taken any medication/i;

export function conditionProbeQuestions(questions: readonly string[] | undefined): string[] {
  return (questions ?? []).filter((text) => text.trim() && !NOT_A_PROBE.test(text)).slice(0, 12);
}

export function conditionQuestionsInstruction(questions: readonly string[]): string {
  return [
    "Not decided yet. Before the decision, ask the questions below (from the patient's discharge condition) that fit what they told you, usually 2 to 4, one per turn, in plain words. Skip anything they already said. Stop at the first answer that points to danger. Say nothing about 9-1-1 or where to go while you ask.",
    'Then call assess_ed_symptom again with their earlier words in patientWords and their answers, word for word, in assessmentAnswers.',
    ...questions.map((text, index) => `${index + 1}. ${text}`),
  ].join('\n');
}

export interface TriageLiveDeps {
  propose?: typeof proposeTriage;
  record?: (row: NewTriageDecisionRow) => Promise<void>;
  loadConfig?: () => WhereToGoConfig | null;
  floorNet?: FloorNet;
}

const OUTAGE: ReadonlySet<string> = new Set(['timeout', 'error', 'no_model']);

/**
 * Nov 27, 2026 (Purnjay: "we don't want Heather to fall back to old rules"):
 * a failed model call is tried once more before today's logic answers. A
 * timeout's second try gets RETRY_AFTER_TIMEOUT_MS, so the worst wait stays
 * near 12 s (Heather has already said she is checking); an error or an
 * unusable answer is tried again with the full limit. No key = no retry.
 */
const RETRYABLE: ReadonlySet<string> = new Set(['timeout', 'error', 'invalid']);
export const RETRY_AFTER_TIMEOUT_MS = TRIAGE_RETRY_AFTER_TIMEOUT_MS;
/** A retry gets what is left of triageLiveBudgetMs() and is skipped under this. */
const MIN_RETRY_MS = 1500;

export type TriageLiveAnswer =
  | { status: 'no_words' }
  /** The model could not be reached: the caller answers with today's logic. */
  | { status: 'fallback'; proposalStatus: string; facts: TriageFacts }
  | { status: 'asking'; key: RequiredQuestionKey | 'conditionQuestions'; question: string; instruction: string; facts: TriageFacts }
  | { status: 'decided'; decision: TriageDecision; instruction: string; facts: TriageFacts };

export async function answerThroughTriageDecision(input: TriageLiveInput, deps: TriageLiveDeps = {}): Promise<TriageLiveAnswer> {
  const facts = factsFromAssessArgs(input.args);
  if (!facts.patientWords) return { status: 'no_words' };
  const config = (deps.loadConfig ?? loadWhereToGoConfig)();
  const context = buildTriageContext({ config, conversation: input.whereToGo, channel: input.channel, setting: 'at_home', brock: input.brock ?? null });
  const floorNet = deps.floorNet ?? brockFloorNet;

  let proposed: ProposeResult | null = null;
  let step = decideTriage({ facts, context, floorNet });
  const probe = input.channel === 'voice' && !input.conditionQuestionsAsked ? conditionProbeQuestions(input.conditionQuestions) : [];
  if (step.status === 'needs_proposal' && probe.length > 0) {
    const row: NewTriageDecisionRow = {
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      channel: input.channel,
      setting: 'at_home',
      mode: 'live',
      step: 'asking',
      askingKey: 'conditionQuestions',
      todayTier: input.todayTier,
      destination: null,
      careTeam: null,
      tier: null,
      decidedBy: null,
      redSignId: null,
      adjustments: [],
      comparedToDischarge: facts.comparedToDischarge,
      happeningNow: facts.happeningNow,
      proposalStatus: 'not_needed',
      reason: null,
      promptVersion: triagePromptVersion(context),
      model: null,
      latencyMs: null,
      wordsSha256: createHash('sha256').update(factsText(facts)).digest('hex'),
    };
    void (deps.record ?? writeTriageDecisionRow)(row).catch(() => undefined);
    logger.info('Triage decision asks the condition questions first', {
      callflowEvent: 'triage_decision.condition_questions',
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      questions: probe.length,
    });
    return { status: 'asking', key: 'conditionQuestions', question: probe.join(' / '), instruction: conditionQuestionsInstruction(probe), facts };
  }
  if (step.status === 'needs_proposal') {
    const propose = deps.propose ?? proposeTriage;
    const startedAt = Date.now();
    proposed = await propose({ facts, context, patientId: input.patientId });
    const left = triageLiveBudgetMs() - (Date.now() - startedAt);
    if (RETRYABLE.has(proposed.status) && left >= MIN_RETRY_MS) {
      const first = proposed;
      const second = await propose(
        { facts, context, patientId: input.patientId },
        { timeoutMs: Math.min(left, first.status === 'timeout' ? RETRY_AFTER_TIMEOUT_MS : triageDecisionTimeoutMs()) }
      );
      logger.info('Triage decision model call retried once', {
        callflowEvent: 'triage_decision.retried',
        patientId: input.patientId,
        firstStatus: first.status,
        secondStatus: second.status,
      });
      proposed = { ...second, latencyMs: first.latencyMs + second.latencyMs };
    }
    step = { status: 'decided', decision: verifyProposal(proposed.proposal, facts, context) };
  }
  const fallBack = Boolean(input.canFallBack && proposed && OUTAGE.has(proposed.status));

  const decision = step.status === 'decided' && !fallBack ? step.decision : null;
  const row: NewTriageDecisionRow = {
    patientId: input.patientId,
    transcriptId: input.transcriptId ?? null,
    channel: input.channel,
    setting: 'at_home',
    mode: 'live',
    step: step.status === 'asking' ? 'asking' : 'decided',
    askingKey: step.status === 'asking' ? step.key : null,
    todayTier: input.todayTier,
    destination: decision?.destination ?? null,
    careTeam: decision?.careTeam ?? null,
    // A fallback row carries today's tier: that is what the patient was told.
    tier: fallBack ? input.todayTier : decision?.tier ?? null,
    decidedBy: fallBack ? 'fallback' : decision?.decidedBy ?? null,
    redSignId: decision?.redSignId ?? null,
    adjustments: fallBack ? ['no_proposal'] : decision?.adjustments ?? [],
    comparedToDischarge: facts.comparedToDischarge,
    happeningNow: facts.happeningNow,
    proposalStatus: proposed?.status ?? 'not_needed',
    reason: decision?.reason ? decision.reason.slice(0, 240) : null,
    promptVersion: triagePromptVersion(context),
    model: proposed?.model ?? null,
    latencyMs: proposed?.latencyMs ?? null,
    wordsSha256: createHash('sha256').update(factsText(facts)).digest('hex'),
  };
  void (deps.record ?? writeTriageDecisionRow)(row).catch((error) => {
    logger.warn('Triage decision row was not written (ignored)', {
      callflowEvent: 'triage_decision.record_failed',
      patientId: input.patientId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  logger.info('Triage decision answered (live)', {
    callflowEvent: 'triage_decision.live',
    patientId: input.patientId,
    transcriptId: input.transcriptId ?? null,
    step: row.step,
    askingKey: row.askingKey,
    todayTier: row.todayTier,
    tier: row.tier,
    destination: row.destination,
    careTeam: row.careTeam,
    decidedBy: row.decidedBy,
    proposalStatus: row.proposalStatus,
    latencyMs: row.latencyMs,
    adjustments: row.adjustments,
  });

  if (step.status === 'asking') {
    return { status: 'asking', key: step.key, question: step.question, instruction: askingInstruction(step.key, step.question), facts };
  }
  if (fallBack) return { status: 'fallback', proposalStatus: proposed!.status, facts };
  const lineOptions = {
    config,
    conversation: input.whereToGo ?? null,
    channel: input.channel === 'sms' ? ('sms' as const) : ('voice' as const),
    setting: 'at_home' as const,
  };
  return { status: 'decided', decision: decision!, instruction: instructionFor(decision!, lineOptions), facts };
}
