/**
 * Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS, on by default): the contract written
 * by the program lead in Wave 0. Plan: docs/ed-pilot-2026-10-16/PLAN.md 6.3.
 *
 * One pass, by topic, across touchpoints (D1, D2, D13): ask once right after the
 * topic is taught, praise what is right, correct what is wrong, add what is missing,
 * move on. No re-ask, no "say it again", no scoring gate that forces a loop.
 * ED lane only; HF and wound teach-back are byte-identical.
 *
 * Pure types and fixed strings. The topic set is teach-back v2's
 * (`TEACH_BACK_TOPICS`, `apps/api/src/lib/teach-back-v2/topics.ts`), reused here so
 * v3 rows feed the same gap profile; v2 itself stays off and unchanged (O13).
 */

import type { TeachBackTopic } from '../teach-back-v2/topics';

/** Heather's overall read, recorded once per topic per contact (6.3.2). */
export type TeachBackV3Outcome = 'correct' | 'partial' | 'incorrect' | 'unscorable';

/** Stored on `teach_back_attempts.score` so the gap profile and Day 2 reinforcement read v3 rows. */
export const TEACH_BACK_V3_OUTCOME_SCORE: Record<TeachBackV3Outcome, 0 | 1 | 2 | 3> = {
  correct: 3,
  partial: 2,
  incorrect: 1,
  unscorable: 0,
};

/** `teach_back_attempts.stage` for v3 rows: Day 0 in-ED is `post`, later contacts are `recheck`. */
export type TeachBackV3Stage = 'post' | 'recheck';

/** The in-ED stage that asks each topic (6.3.1 table). */
export type TeachBackV3InEdStage = 'TB_DIAGNOSIS' | 'TB_HOMECARE' | 'TB_FOLLOWUP' | 'TB_WARNING_SIGNS';

export const TEACH_BACK_V3_TOPIC_STAGE: Record<TeachBackTopic, TeachBackV3InEdStage> = {
  DIAGNOSIS_AND_UNCERTAINTY: 'TB_DIAGNOSIS',
  PENDING_RESULTS: 'TB_DIAGNOSIS',
  MEDICATIONS_START: 'TB_HOMECARE',
  MEDICATIONS_CHANGE_STOP: 'TB_HOMECARE',
  HOME_CARE: 'TB_HOMECARE',
  FOLLOW_UP_APPOINTMENTS: 'TB_FOLLOWUP',
  RETURN_PRECAUTIONS: 'TB_WARNING_SIGNS',
};

/** Conversation order of the in-ED stages. */
export const TEACH_BACK_V3_STAGE_ORDER: readonly TeachBackV3InEdStage[] = [
  'TB_DIAGNOSIS',
  'TB_HOMECARE',
  'TB_FOLLOWUP',
  'TB_WARNING_SIGNS',
];

/**
 * The per-topic questions (Appendix C, L2 L3 L6 L10 L11). English is IRB-study
 * wording; Spanish carries the same meaning (O11). `{name}` is the main new
 * required medicine's name as printed (never generated).
 */
export const TEACH_BACK_V3_QUESTIONS = {
  diagnosis: {
    en: 'In your own words, what did the team find today, and what is still not certain?',
    es: 'En sus propias palabras, ¿qué encontró hoy el equipo y qué todavía no es seguro?',
  },
  medicine: {
    en: "Walk me through how you'll take the {name}: how many times a day, and for how many days?",
    es: 'Cuénteme cómo va a tomar {name}: ¿cuántas veces al día y por cuántos días?',
  },
  followUp: {
    en: 'Who will you see next, and when?',
    es: '¿A quién va a ver después, y cuándo?',
  },
  warningSigns: {
    en: "What's the most important thing that would make you come back to the ER?",
    es: '¿Qué es lo más importante que le haría volver a la sala de emergencias?',
  },
  warningSignsChestPain: {
    en: "If chest pain or pressure came back once you're home, what would you do?",
    es: 'Si el dolor o la presión en el pecho volviera cuando esté en casa, ¿qué haría?',
  },
} as const;

/** The tool result for every ED `log_teach_back_result` call (6.3.2). Never asks again. */
export const TEACH_BACK_V3_RECORDED_RESULT = {
  en: 'Recorded. If anything was missing or wrong, say it in one or two sentences and move on.',
  es: 'Registrado. Si faltó algo o algo estuvo mal, dilo en una o dos frases y sigue adelante.',
} as const;

/** Standing mechanics rule (6.3.2), EN and ES. */
export const TEACH_BACK_V3_STANDING_RULE = {
  en: 'Each teach-back question belongs to its topic. Once a topic is done, do not go back to quiz it.',
  es: 'Cada pregunta de repaso pertenece a su tema. Cuando un tema termina, no vuelvas a preguntarlo.',
} as const;

/**
 * `log_teach_back_result` arguments on the ED lane (v3 schema; HF schema unchanged).
 * `attempts` is always 1. `reTaught` = added or corrected something.
 * `patientWords` = only words heard from the patient on this contact (the server's
 * quote-heard check stores `unscorable` with the real words when it fails; it never
 * asks for a re-ask). `missingConcepts` = what Heather added or corrected.
 */
export interface LogTeachBackResultArgsV3 {
  itemKey: string;
  outcome: TeachBackV3Outcome;
  attempts: 1;
  reTaught: boolean;
  patientWords: string;
  missingConcepts?: string[];
}

/** Day 2 / Day 7 / Day 1 text reinforcement limits (D13, 3.1). */
export const TEACH_BACK_V3_REINFORCEMENT_LIMITS = {
  day2CallMaxTopics: 2,
  day7CallTopics: ['RETURN_PRECAUTIONS', 'MEDICATIONS_START'] as readonly TeachBackTopic[],
  day1TextReminderLines: 1,
} as const;

/**
 * Phrases that must never appear as an instruction in an ED teach-back prompt or
 * tool result (6.3.5, R1). A test may allow a phrase only inside a prohibition
 * ("Never say 'do you understand'") or inside the escalation safety confirmation
 * (post-escalation step 4, which D1 exempts).
 */
export const TEACH_BACK_V3_FORBIDDEN_PHRASES: readonly string[] = [
  'required this stage',
  're-teach ONCE',
  'RE-ASK',
  'say it again',
  'tell me once more',
  'ask again',
  'you hit the most important ones',
  'does that make sense',
  'do you understand',
  'same-day recheck',
  're-checked the same day',
  'be seen today',
];
