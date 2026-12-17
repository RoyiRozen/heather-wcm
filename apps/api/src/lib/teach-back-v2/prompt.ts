/**
 * Teach-back v2 prompt text and tool (FEATURE_ED_TEACHBACK_V2).
 *
 * In-ED session order (plan 2.3): open ask in their own words → per-topic
 * prompts only for topics they did not bring up → score each topic (pre) →
 * teach ONLY topics ≤2, safety order → re-ask each taught topic (post), re-teach
 * at most once → stop early if everything is a 3. The friendly RA-present
 * greeting and the "What questions do you have for me?" close are unchanged.
 *
 * At-home calls (plan 3.1): ONE short reinforcement per call for the top open
 * gap, re-checked in their own words and scored as a retention attempt.
 *
 * English only in v1 of this change; a Spanish call keeps the existing flow.
 */
import type { KeyPoint } from './key-points';
import { TOPIC_LABELS, TOPIC_SAFETY_ORDER, type TeachBackTopic, type TopicState } from './topics';

export const RECORD_TOPIC_SCORE_TOOL_NAME = 'record_topic_score';

export const RECORD_TOPIC_SCORE_TOOL = {
  type: 'function' as const,
  name: RECORD_TOPIC_SCORE_TOOL_NAME,
  description:
    "Record how well the patient explained ONE teach-back topic in their own words, on a 0–3 scale: 0 = did not come up, 1 = wrong or unsafe, 2 = partial, 3 = correct in their own words. stage 'pre' = before you taught it (their first answer), 'post' = after you taught it and re-asked, 'recheck' = a later call's re-check. Call it once per topic per stage, right after you hear the answer. Never score silence or a bare 'yes' as understanding.",
  parameters: {
    type: 'object',
    properties: {
      topic: {
        type: 'string',
        enum: [
          'DIAGNOSIS_AND_UNCERTAINTY',
          'RETURN_PRECAUTIONS',
          'MEDICATIONS_START',
          'MEDICATIONS_CHANGE_STOP',
          'HOME_CARE',
          'FOLLOW_UP_APPOINTMENTS',
          'PENDING_RESULTS',
        ],
      },
      stage: { type: 'string', enum: ['pre', 'post', 'recheck'] },
      score: { type: 'integer', enum: [0, 1, 2, 3] },
      patientWords: { type: 'string', description: "The patient's own words for this topic (short quote)." },
      missing: { type: 'string', description: 'Which key points were missing or wrong, briefly.' },
    },
    required: ['topic', 'stage', 'score', 'patientWords'],
  },
};

/** Chat-completions (SMS) shape of the same tool. */
export const RECORD_TOPIC_SCORE_CHAT_TOOL = {
  type: 'function' as const,
  function: {
    name: RECORD_TOPIC_SCORE_TOOL.name,
    description: RECORD_TOPIC_SCORE_TOOL.description,
    parameters: RECORD_TOPIC_SCORE_TOOL.parameters,
  },
};

function keyPointLines(points: KeyPoint[], topics: readonly TeachBackTopic[]): string[] {
  const lines: string[] = [];
  for (const topic of topics) {
    const mine = points.filter((p) => p.topic === topic);
    if (!mine.length) continue;
    lines.push(`${topic} — ${TOPIC_LABELS[topic]}:`);
    for (const p of mine) {
      const tag = p.booking === 'to_book' ? ' (NOT booked yet — they must book)' : p.booking === 'booked' ? ' (booked)' : '';
      lines.push(`  • ${p.expected}${tag}`);
    }
  }
  return lines;
}

export function buildTeachBackV2Stages(points: KeyPoint[]): { assessment: string; behavioral: string; coaching: string } {
  const topics = TOPIC_SAFETY_ORDER.filter((t) => points.some((p) => p.topic === t));
  const kp = keyPointLines(points, topics).join('\n');
  return {
    assessment: `STAGE: ASSESS FIRST — HEAR WHAT THEY ALREADY UNDERSTOOD (do not teach yet).
- Open ask, exactly: "In your own words, what did the team tell you about why you were here and what to do at home?" Then listen; do not correct anything yet.
- For each topic below that they did NOT bring up, ask ONE short, open prompt (e.g. "What did they say about when to come back or call 911?"). One question per turn.
- After each topic, call record_topic_score with stage "pre" and a 0–3 score against its key points: 0 did not come up, 1 wrong or unsafe, 2 partial, 3 correct in their own words.
- Topics for this patient, with the key points they should be able to say back (their own discharge instructions):
${kp}`,
    behavioral: `STAGE: TEACH ONLY THE GAPS.
- Teach only topics scored 2 or lower, in this order: ${topics.join(' → ')}. Skip any topic scored 3 — do not re-teach what they already know.
- Plain language, two or three points at a time, from the key points above (use query_patient_education for anything beyond them). Praise what they got before filling what they missed.
- If every topic scored 3, say so warmly and go straight to the close.`,
    coaching: `STAGE: RE-ASK WHAT YOU TAUGHT.
- For each topic you taught, ask them to say it back in their own words, then call record_topic_score with stage "post".
- If it is still 2 or lower, re-teach ONCE, re-ask, and record "post" again. Never more than one re-teach per topic.
- A post score of 1 or 0 on return precautions or a medication topic is flagged to the care team automatically — you do not need to say so.
- Aim for about 15 minutes in total.`,
  };
}

/** Plan 3.1: one reinforcement per follow-up call for the top open gap. */
export function buildReinforcementBlock(gaps: TopicState[], points: KeyPoint[]): string | null {
  const top = gaps[0];
  if (!top) return null;
  const kp = points.filter((p) => p.topic === top.topic).map((p) => `  • ${p.expected}`);
  return `TEACH-BACK FOLLOW-UP (one topic this call).
- Their weakest topic from the last teach-back: ${top.topic} — ${TOPIC_LABELS[top.topic]} (last score ${top.effectiveScore}/3).
- Once, at a natural point after the symptom check: give ONE short reinforcement from the key points below, then ask them to say it back in their own words and call record_topic_score with stage "recheck".
- Do not re-teach any other topic on this call.
${kp.join('\n')}`;
}
