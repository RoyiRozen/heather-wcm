/**
 * Teach-back v3, the Day 1 text (WS-C, D13, 3.1): ONE reminder line for the
 * top open safety topic, never a question (texts never quiz). Pure.
 *
 * The line rides the Day 1 check-in text that WS-F composes
 * (apps/api/src/lib/ed-safety-ops/day1-text.ts, `extraLines`). Callers check
 * ED_TEACHBACK_ONE_PASS first; null = add nothing (no open safety topic, or the
 * topic has no reminder).
 *
 * The warning-sign line uses WHERE TO GO's one action for the patient's row
 * when the caller has it (chest pain: "Call 911. Do not drive yourself."),
 * else the same fallback the stage text uses.
 */
import { SAFETY_CRITICAL_TOPICS, TOPIC_SAFETY_ORDER, type TeachBackTopic, type TopicState } from '../teach-back-v2/topics';
import { isTopicOpen } from './gaps';

export type Day1ReminderLanguage = 'en' | 'es';

/** The top open safety topic among those the patient has teach-back content for. */
export function selectDay1ReminderTopic(input: {
  available: readonly TeachBackTopic[];
  states: readonly TopicState[];
}): TeachBackTopic | null {
  const available = new Set(input.available);
  for (const topic of TOPIC_SAFETY_ORDER) {
    if (!SAFETY_CRITICAL_TOPICS.includes(topic) || !available.has(topic)) continue;
    if (isTopicOpen(input.states.find((s) => s.topic === topic))) return topic;
  }
  return null;
}

const FALLBACK_ACTION: Record<Day1ReminderLanguage, string> = {
  en: 'go back to the emergency department, or call 911 if it is an emergency.',
  es: 'regrese a la sala de emergencias, o llame al 911 si es una emergencia.',
};

/** "Go back to the emergency department. Call 911 ..." -> mid-sentence form. */
function midSentence(action: string): string {
  const t = action.trim();
  if (!t) return t;
  const lowered = /^[A-ZÁÉÍÓÚÑ](?![A-ZÁÉÍÓÚÑ])/.test(t) ? `${t[0].toLowerCase()}${t.slice(1)}` : t;
  return /[.!]$/.test(lowered) ? lowered : `${lowered}.`;
}

/**
 * The one reminder line, or null. Never a question, never a number other than
 * 911 (which is only in the fallback or WHERE TO GO's own action), no em dashes.
 */
export function buildDay1ReminderLine(input: {
  topic: TeachBackTopic | null;
  language: Day1ReminderLanguage;
  /** WHERE TO GO's one action for the patient's row (its `er.action`), when known. */
  whereToGoAction?: string | null;
  /** The new required medicine's name as printed on the papers, when known. */
  medicineName?: string | null;
}): string | null {
  const es = input.language === 'es';
  const lead = es ? 'Un recordatorio de su visita: ' : 'One reminder from your visit: ';
  switch (input.topic) {
    case 'RETURN_PRECAUTIONS': {
      const action = input.whereToGoAction?.trim() ? midSentence(input.whereToGoAction) : FALLBACK_ACTION[input.language];
      return es
        ? `${lead}si aparece alguna señal de alarma de sus papeles, ${action}`
        : `${lead}if any warning sign on your papers happens, ${action}`;
    }
    case 'MEDICATIONS_START': {
      const name = input.medicineName?.trim();
      return es
        ? `${lead}tome ${name ? name : 'su medicamento nuevo'} exactamente como dicen sus papeles, todos los días indicados, aunque se sienta mejor.`
        : `${lead}take ${name ? `the ${name}` : 'your new medicine'} exactly as your papers say, for all the days, even if you feel better.`;
    }
    case 'MEDICATIONS_CHANGE_STOP':
      return es
        ? `${lead}siga lo que dicen sus papeles sobre qué medicamentos cambiar o dejar de tomar.`
        : `${lead}follow what your papers say about which medicines to change or stop.`;
    default:
      return null;
  }
}
