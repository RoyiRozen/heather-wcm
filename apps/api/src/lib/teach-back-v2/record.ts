/**
 * record_topic_score → the teach_back_attempts ledger (FEATURE_ED_TEACHBACK_V2).
 *
 * pre → 'baseline', post → 'reassessment' (the next attempt number, so the one
 * allowed re-teach is its own row), recheck (a later call) → 'retention'. Every
 * row keeps the 0–3 score, the categorical outcome the rest of the system reads,
 * the patient's words, and the turn it came from.
 *
 * A post/recheck score of 1 or 0 on return precautions or a medication topic
 * raises ONE YELLOW care-team task per (episode, topic): a pending item of type
 * discharge_instruction_confusion. Nothing here pages anyone.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { pendingItemRepository } from '../../../../../packages/storage/src/repositories/pending-item-repository';
import { teachBackAttemptRepository } from '../../../../../packages/storage/src/repositories/teach-back-attempt-repository';
import type { TeachBackAttemptStage } from '../../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../feature-flags';
import { ACTIVITY_SUMMARIES, logEdActivity } from '../ed-episode/activity';
import {
  SAFETY_CRITICAL_TOPICS,
  TOPIC_LABELS,
  isTeachBackTopic,
  isTopicScore,
  scoreToOutcome,
  type TeachBackTopic,
  type TopicScore,
} from './topics';

const logger = createLogger('teach-back-v2');

export const TEACH_BACK_V2_RUBRIC_VERSION = 'teachback-v2';
export const TEACH_BACK_V2_SCORER_VERSION = 'teachback-v2-live-model';
export const YELLOW_TASK_PREFIX = '[Teach-back YELLOW]';

const STAGE: Record<string, TeachBackAttemptStage> = { pre: 'baseline', post: 'reassessment', recheck: 'retention' };

export interface RecordTopicScoreContext {
  patientId: string | null;
  transcriptId: string | null;
  episodeKey: string | null;
  callId: string;
  language?: string | null;
  diagnosis?: string | null;
}

export type RecordTopicScoreResult =
  | { recorded: true; topic: TeachBackTopic; stage: TeachBackAttemptStage; score: TopicScore; yellowTask: boolean; next: string }
  | { recorded: false; reason: string };

/** Pure validation, exported for tests. */
export function parseTopicScoreArgs(args: Record<string, unknown>):
  | { ok: true; topic: TeachBackTopic; stage: TeachBackAttemptStage; score: TopicScore; patientWords: string; missing: string | null }
  | { ok: false; reason: string } {
  const topic = args.topic;
  const stage = STAGE[String(args.stage ?? '')];
  const score = typeof args.score === 'string' ? Number(args.score) : args.score;
  if (!isTeachBackTopic(topic)) return { ok: false, reason: 'unknown topic' };
  if (!stage) return { ok: false, reason: "stage must be 'pre', 'post' or 'recheck'" };
  if (!isTopicScore(score)) return { ok: false, reason: 'score must be 0, 1, 2 or 3' };
  const patientWords = typeof args.patientWords === 'string' ? args.patientWords.trim() : '';
  // Silence or a bare "yes" is never understanding (the 0107 rule).
  if (score >= 2 && /^(yes|yeah|yep|ok|okay|uh-?huh|mm-?hmm|sure|right)\W*$/i.test(patientWords || 'yes')) {
    return { ok: false, reason: 'a bare yes or silence cannot score 2 or 3 — ask them to say it in their own words' };
  }
  const missing = typeof args.missing === 'string' && args.missing.trim() ? args.missing.trim() : null;
  return { ok: true, topic, stage, score, patientWords, missing };
}

export function shouldRaiseYellowTask(topic: TeachBackTopic, stage: TeachBackAttemptStage, score: TopicScore): boolean {
  return stage !== 'baseline' && score <= 1 && SAFETY_CRITICAL_TOPICS.includes(topic);
}

async function raiseYellowTaskOnce(patientId: string, episodeKey: string, topic: TeachBackTopic, words: string): Promise<boolean> {
  const marker = `${YELLOW_TASK_PREFIX} ${topic} (${episodeKey})`;
  const open = await pendingItemRepository.findByPatientIdAndStatus(patientId, 'pending');
  if (open.some((item) => item.description.startsWith(marker))) return false;
  await pendingItemRepository.create({
    patientId,
    itemType: 'discharge_instruction_confusion',
    description: `${marker}: still unclear after one re-teach — ${TOPIC_LABELS[topic]}. Patient said: "${words.slice(0, 200)}". Please call today to go over it.`,
    resolutionOwner: 'care_team',
    requiresPatientAction: false,
    source: 'call',
  });
  return true;
}

export async function handleRecordTopicScore(
  args: Record<string, unknown>,
  ctx: RecordTopicScoreContext
): Promise<RecordTopicScoreResult> {
  if (!isFeatureEnabled('FEATURE_ED_TEACHBACK_V2')) return { recorded: false, reason: 'teach-back v2 is off' };
  const parsed = parseTopicScoreArgs(args);
  if (!parsed.ok) return { recorded: false, reason: parsed.reason };
  if (!ctx.patientId || !ctx.transcriptId || !ctx.episodeKey) {
    // Never a patient-wide fallback (0107): a mis-scoped row would silently
    // suppress a later episode's assessment.
    return { recorded: false, reason: 'no episode for this call; keep going, the score was not stored' };
  }
  const { topic, stage, score, patientWords, missing } = parsed;
  const attemptNumber =
    stage === 'baseline' ? 1 : await teachBackAttemptRepository.nextAttemptNumber(ctx.transcriptId, topic, stage);
  await teachBackAttemptRepository.recordAttempt({
    patientId: ctx.patientId,
    transcriptId: ctx.transcriptId,
    episodeKey: ctx.episodeKey,
    itemKey: topic,
    topic,
    stage,
    attemptNumber,
    outcome: scoreToOutcome(score),
    score,
    patientWords: patientWords || null,
    missingConcepts: missing ? [missing] : null,
    evidenceTurnRefs: [`tool:${ctx.callId}`],
    scorerKind: 'model',
    scorerVersion: TEACH_BACK_V2_SCORER_VERSION,
    rubricVersion: TEACH_BACK_V2_RUBRIC_VERSION,
    language: ctx.language ?? null,
    diagnosis: ctx.diagnosis ?? null,
    required: SAFETY_CRITICAL_TOPICS.includes(topic),
  });

  logEdActivity({
    patientId: ctx.patientId,
    transcriptId: ctx.transcriptId,
    actorType: 'AI',
    activityType: 'EDUCATION',
    kind: 'explained',
    summary: ACTIVITY_SUMMARIES.teachBackScored,
    linkedTurnRefs: [`tool:${ctx.callId}`],
  });

  let yellowTask = false;
  if (shouldRaiseYellowTask(topic, stage, score)) {
    yellowTask = await raiseYellowTaskOnce(ctx.patientId, ctx.episodeKey, topic, patientWords).catch((error: unknown) => {
      logger.error('Teach-back YELLOW task not created', error, { topic });
      return false;
    });
  }
  const next =
    stage === 'baseline'
      ? score === 3
        ? 'Scored 3 — do not teach this topic.'
        : 'Teach this topic in the teaching stage (safety order), then re-ask.'
      : score >= 3
        ? 'Understood — move on.'
        : stage === 'reassessment' && attemptNumber < 2
          ? 'Still unclear: re-teach ONCE, re-ask, and record "post" again.'
          : 'Leave it here — no more re-teaching on this call; it carries into the follow-up calls.';
  return { recorded: true, topic, stage, score, yellowTask, next };
}
