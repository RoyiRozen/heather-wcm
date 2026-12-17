/**
 * Teach-back v3 (WS-C): did this Heather turn ask a topic's teach-back
 * question? Pure. Used by the voice router's quote-heard window, which starts
 * at the topic's question (PLAN 6.3.2, the window fix): an earlier symptom talk
 * ("I had a fever last night") never counts as the patient's answer.
 *
 * Generous on purpose: a missed match only falls back to today's window.
 * English and Spanish; accents folded.
 */
import { askedForWarningSigns } from '../../../../../packages/triage/src/emergency-referral-detection';
import type { TeachBackTopic } from '../teach-back-v2/topics';

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[‘’]/g, "'");
}

const TOPIC_QUESTION_PATTERNS: Record<TeachBackTopic, RegExp> = {
  DIAGNOSIS_AND_UNCERTAINTY:
    /\b(what did the team find|what (?:did|do) (?:they|we) (?:find|rule out)|still not (?:certain|sure)|what (?:did|they) (?:not )?rule(?:d)? out|what your test results meant|que encontro hoy el equipo|todavia no es seguro|que descartaron)\b/,
  PENDING_RESULTS: /\b(still pending|results? (?:still )?to come|resultado(?:s)? pendiente)\b/,
  MEDICATIONS_START:
    /\b(walk me through how you(?:'ll| will| are|'re)? tak|how many times a day|cuenteme como va a tomar|como lo esta tomando|cuantas veces al dia)\b/,
  MEDICATIONS_CHANGE_STOP: /\b(which medicines? (?:to )?(?:change|stop)|medicines? (?:you'll|you will) stop|que medicamentos (?:cambia|deja))\b/,
  HOME_CARE:
    /\b(by when should you (?:expect|start)|expect to (?:be )?feel(?:ing)? better|what will you do if you (?:don't|are not)|para cuando deberia (?:empezar a )?sentirse mejor)\b/,
  FOLLOW_UP_APPOINTMENTS:
    /\b(who will you see next|who are you seeing|what you have set up for follow-up|follow-up plan in your own words|your plan for seeing a doctor|a quien va a ver|plan de seguimiento|plan para ver a un medico)\b/,
  RETURN_PRECAUTIONS: /$^/, // decided by askedForWarningSigns below
};

export function assistantAskedTopicQuestion(text: string | null | undefined, topic: TeachBackTopic): boolean {
  if (!text || !text.trim()) return false;
  // ED items only reach this window, so the one-pass questions count (switch-gated inside).
  if (topic === 'RETURN_PRECAUTIONS') return askedForWarningSigns(text, { edLane: true });
  return TOPIC_QUESTION_PATTERNS[topic].test(fold(text));
}
