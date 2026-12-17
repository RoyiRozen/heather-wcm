/**
 * Teach-back v2 (FEATURE_ED_TEACHBACK_V2): the fixed topic set, the 0–3 scale,
 * and the per-encounter gap profile. Pure.
 *
 * Scale: 0 = missing (did not come up) · 1 = wrong or unsafe · 2 = partial ·
 * 3 = correct in the patient's own words. A topic is a GAP when its final score
 * is 2 or lower. The gap profile is ordered by safety: return precautions and
 * medications first.
 */
import { TEACH_BACK_TOPICS, type TeachBackTopic } from '../../../../../packages/storage/src/schema';

export { TEACH_BACK_TOPICS, type TeachBackTopic };

export function isTeachBackTopic(value: unknown): value is TeachBackTopic {
  return typeof value === 'string' && (TEACH_BACK_TOPICS as readonly string[]).includes(value);
}

/** Safety order for teaching and for the gap profile. */
export const TOPIC_SAFETY_ORDER: readonly TeachBackTopic[] = [
  'RETURN_PRECAUTIONS',
  'MEDICATIONS_START',
  'MEDICATIONS_CHANGE_STOP',
  'FOLLOW_UP_APPOINTMENTS',
  'PENDING_RESULTS',
  'DIAGNOSIS_AND_UNCERTAINTY',
  'HOME_CARE',
];

export const TOPIC_LABELS: Record<TeachBackTopic, string> = {
  DIAGNOSIS_AND_UNCERTAINTY: 'Why they were in the ED, and what the tests could not rule out',
  RETURN_PRECAUTIONS: 'When to come back or call 911',
  MEDICATIONS_START: 'New medicines: what, how, how long',
  MEDICATIONS_CHANGE_STOP: 'Medicines to change or stop',
  HOME_CARE: 'What to do at home, and what to expect',
  FOLLOW_UP_APPOINTMENTS: 'Follow-up: who, when, booked or not',
  PENDING_RESULTS: 'Results still pending, and who will call',
};

/** Topics that raise a YELLOW care-team task when still ≤1 after the re-teach. */
export const SAFETY_CRITICAL_TOPICS: readonly TeachBackTopic[] = [
  'RETURN_PRECAUTIONS',
  'MEDICATIONS_START',
  'MEDICATIONS_CHANGE_STOP',
];

export type TopicScore = 0 | 1 | 2 | 3;

export function isTopicScore(value: unknown): value is TopicScore {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

/** The existing ledger's categorical outcome for a 0–3 score. */
export function scoreToOutcome(score: TopicScore): 'correct' | 'partial' | 'incorrect' {
  return score === 3 ? 'correct' : score === 2 ? 'partial' : 'incorrect';
}

/** Legacy module item keys → topic, so v1 history reads into the v2 profile. */
export const LEGACY_ITEM_TOPIC: Record<string, TeachBackTopic> = {
  abd_return_precautions: 'RETURN_PRECAUTIONS',
  abd_recheck_window: 'FOLLOW_UP_APPOINTMENTS',
  abd_normal_not_nothing: 'DIAGNOSIS_AND_UNCERTAINTY',
  cp_return_precautions: 'RETURN_PRECAUTIONS',
  cp_followup_booked: 'FOLLOW_UP_APPOINTMENTS',
  cp_normal_scope: 'DIAGNOSIS_AND_UNCERTAINTY',
  abx_how_to_take: 'MEDICATIONS_START',
  abx_improvement_checkpoint: 'HOME_CARE',
  abx_return_precautions: 'RETURN_PRECAUTIONS',
  doc_followup_plan: 'FOLLOW_UP_APPOINTMENTS',
};

export function topicForItemKey(itemKey: string): TeachBackTopic | null {
  if (isTeachBackTopic(itemKey)) return itemKey;
  if (/^doc_return_precaution_\d+$/.test(itemKey)) return 'RETURN_PRECAUTIONS';
  return LEGACY_ITEM_TOPIC[itemKey] ?? null;
}

/** One scored attempt as the profile needs it (a projection of teach_back_attempts). */
export interface TopicAttempt {
  id?: string;
  topic: TeachBackTopic;
  stage: 'baseline' | 'reassessment' | 'retention';
  score: TopicScore | null;
  clinicianScore?: TopicScore | null;
  createdAt: Date;
}

export interface TopicState {
  topic: TeachBackTopic;
  preScore: TopicScore | null;
  /** Latest post-teaching score (reassessment or retention), model or clinician. */
  finalScore: TopicScore | null;
  /** The score the gap decision uses: clinician over model when both exist. */
  effectiveScore: TopicScore | null;
  history: Array<{ stage: TopicAttempt['stage']; score: TopicScore | null; clinicianScore: TopicScore | null; at: Date }>;
  isGap: boolean;
}

const effective = (a: TopicAttempt): TopicScore | null => (a.clinicianScore ?? a.score) ?? null;

/**
 * Per-topic state across an encounter (every attempt, all calls). The latest
 * attempt decides; a clinician's score on that attempt wins over the model's.
 * Topics never assessed are not gaps here — they are "not yet asked", which
 * the caller handles (the open ask covers them first).
 */
export function buildTopicStates(attempts: TopicAttempt[], topics: readonly TeachBackTopic[] = TEACH_BACK_TOPICS): TopicState[] {
  return topics.map((topic) => {
    const mine = attempts.filter((a) => a.topic === topic).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const baseline = mine.filter((a) => a.stage === 'baseline');
    const post = mine.filter((a) => a.stage !== 'baseline');
    const latest = mine[mine.length - 1];
    const effectiveScore = latest ? effective(latest) : null;
    return {
      topic,
      preScore: baseline.length ? effective(baseline[0]) : null,
      finalScore: post.length ? effective(post[post.length - 1]) : null,
      effectiveScore,
      history: mine.map((a) => ({ stage: a.stage, score: a.score, clinicianScore: a.clinicianScore ?? null, at: a.createdAt })),
      isGap: effectiveScore !== null && effectiveScore <= 2,
    };
  });
}

/** Gaps (final ≤2), safety-ordered — what follow-up calls reinforce. */
export function gapProfile(attempts: TopicAttempt[]): TopicState[] {
  const states = buildTopicStates(attempts);
  return TOPIC_SAFETY_ORDER.map((t) => states.find((s) => s.topic === t)!).filter((s) => s.isGap);
}

/** Should a YELLOW care-team task be raised for this topic after the re-teach? */
export function needsYellowTask(state: TopicState): boolean {
  return (
    SAFETY_CRITICAL_TOPICS.includes(state.topic) &&
    state.finalScore !== null &&
    state.effectiveScore !== null &&
    state.effectiveScore <= 1
  );
}
