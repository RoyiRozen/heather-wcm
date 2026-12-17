/**
 * Teach-back v3 gaps across touchpoints (WS-C, D13). Pure.
 *
 * Teach-back v2's gap profile (`buildTopicStates` / `gapProfile`,
 * apps/api/src/lib/teach-back-v2/topics.ts) runs here with FEATURE_ED_TEACHBACK_V2
 * off: v3 rows land on the same ledger (`teach_back_attempts`, topic + 0 to 3
 * score) and the per-item projection (`teach_back_results`), so a later call
 * reads where each topic finally landed. v2 itself is untouched.
 *
 * Sources, newest wins per topic:
 *  - the episode's topic attempts (v3 rows, and v2 rows if v2 ever ran);
 *  - the per-item history (`teach_back_results`, itemKey -> last outcome),
 *    mapped to topics with `topicForItemKey`. This is what every ED call already
 *    loads (`teachBackRepository.getHistoryForPatient`), so the reinforcement
 *    works on calls whose attempts were never loaded.
 *
 * A topic is OPEN when its latest answer was not `correct` (partial, incorrect
 * or unscorable), or when this patient was never asked it on any contact (no
 * Day 0 answer on file is not proof they know it; safer to reinforce once).
 * Reinforcement limits (D13, 3.1): Day 2 at most two open topics in safety
 * order; Day 7 one, and only warning signs or the required medicine.
 */
import {
  buildTopicStates,
  TOPIC_SAFETY_ORDER,
  topicForItemKey,
  type TopicAttempt,
  type TopicScore,
  type TopicState,
} from '../teach-back-v2/topics';
import type { TeachBackTopic } from '../teach-back-v2/topics';
import { TEACH_BACK_V3_OUTCOME_SCORE, TEACH_BACK_V3_REINFORCEMENT_LIMITS, type TeachBackV3Outcome } from './types';
import type { TeachBackV3Touchpoint } from './prompt';

/** itemKey -> last outcome (the v1 projection, plus `unscorable` for v3 rows). */
export type TeachBackHistoryV3 = Record<string, TeachBackV3Outcome | undefined>;

function isOutcome(value: unknown): value is TeachBackV3Outcome {
  return value === 'correct' || value === 'partial' || value === 'incorrect' || value === 'unscorable';
}

/**
 * The per-item history as topic attempts. The history has no timestamps, so
 * every row gets the same instant (`at`), older than any ledger row passed
 * beside it: a ledger row for the same topic always wins.
 */
export function topicAttemptsFromHistory(history: TeachBackHistoryV3 | undefined, at = new Date(0)): TopicAttempt[] {
  const byTopic = new Map<TeachBackTopic, TopicScore>();
  for (const [itemKey, outcome] of Object.entries(history ?? {})) {
    if (!isOutcome(outcome)) continue;
    const topic = topicForItemKey(itemKey);
    if (!topic) continue;
    const score = TEACH_BACK_V3_OUTCOME_SCORE[outcome];
    // A topic with several items (doc_return_precaution_1..3) is only as good as its weakest item.
    const prior = byTopic.get(topic);
    byTopic.set(topic, prior === undefined ? score : (Math.min(prior, score) as TopicScore));
  }
  return [...byTopic.entries()].map(([topic, score]) => ({ topic, stage: 'reassessment', score, createdAt: at }));
}

/** Topic states from the ledger and the per-item history (ledger rows win for a topic they cover). */
export function teachBackV3TopicStates(input: {
  attempts?: readonly TopicAttempt[];
  history?: TeachBackHistoryV3;
}): TopicState[] {
  const attempts = [...(input.attempts ?? [])];
  const ledgerTopics = new Set(attempts.map((a) => a.topic));
  const fromHistory = topicAttemptsFromHistory(input.history).filter((a) => !ledgerTopics.has(a.topic));
  return buildTopicStates([...fromHistory, ...attempts]);
}

/** Open = never asked, or the latest answer was not correct (score 0 to 2). */
export function isTopicOpen(state: TopicState | undefined): boolean {
  if (!state) return true;
  return state.effectiveScore === null || state.effectiveScore <= 2;
}

/**
 * The topics to reinforce on this at-home contact, safety-ordered, among the
 * topics this patient has teach-back content for (`available`).
 */
export function selectReinforcementTopics(input: {
  touchpoint: TeachBackV3Touchpoint;
  available: readonly TeachBackTopic[];
  states: readonly TopicState[];
}): TeachBackTopic[] {
  const available = new Set(input.available);
  const open = TOPIC_SAFETY_ORDER.filter(
    (topic) => available.has(topic) && isTopicOpen(input.states.find((s) => s.topic === topic))
  );
  if (input.touchpoint === 'day7') {
    const allowed = new Set(TEACH_BACK_V3_REINFORCEMENT_LIMITS.day7CallTopics);
    return open.filter((topic) => allowed.has(topic)).slice(0, 1);
  }
  return open.slice(0, TEACH_BACK_V3_REINFORCEMENT_LIMITS.day2CallMaxTopics);
}

/** The at-home contact kind for a touchpoint purpose (unknown at-home calls use the Day 2 limits). */
export function teachBackV3TouchpointFor(purpose: string | null | undefined): TeachBackV3Touchpoint {
  return typeof purpose === 'string' && /day7|wrap/.test(purpose) ? 'day7' : 'day2';
}
