/**
 * Patient-facing phrasing over the WPH Cares contact-timing benchmark.
 *
 * The benchmark (contact-timing-benchmark.ts, digitized from Light et al.,
 * Cureus 2025) has been in the repo unused — nothing consumed BEST_TIME_BY_DAY,
 * and the `resolveBestCallTime` referenced in its header comment never existed.
 * This module is the consumer: it turns a day-of-week into something Heather can
 * say out loud when agreeing a callback or a text with the patient.
 *
 * Deliberately soft. The benchmark is a population average from one hospital's
 * ED-discharge program, not a fact about this patient, so it is offered as a
 * suggestion and any time the patient prefers wins. It is a starting point for
 * the conversation, never an argument to have with them.
 */

import {
  BEST_TIME_BY_DAY,
  type DayOfWeek,
} from './contact-timing-benchmark';

/** Windows are whole hours in the source data; render them the way people speak. */
function clockPhrase(hour: number, minute = 0): string {
  const suffix = hour >= 12 ? 'pm' : 'am';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return minute === 0 ? `${h12}${suffix}` : `${h12}:${String(minute).padStart(2, '0')}${suffix}`;
}

export interface OutreachTimeOffer {
  day: DayOfWeek;
  /** [startHour, endHour) local. */
  window: [number, number];
  /** The single best time inside the window, for when the patient says "you pick". */
  suggestedHour: number;
  suggestedMinute: number;
  /** e.g. "between 5pm and 8pm" — drop straight into a spoken sentence. */
  windowPhrase: string;
  /** e.g. "around 6:33pm". */
  suggestedPhrase: string;
}

export function buildOutreachTimeOffer(day: DayOfWeek): OutreachTimeOffer {
  const best = BEST_TIME_BY_DAY[day];
  const [start, end] = best.window;
  return {
    day,
    window: best.window,
    suggestedHour: best.estHour,
    suggestedMinute: best.estMinute,
    windowPhrase: `between ${clockPhrase(start)} and ${clockPhrase(end)}`,
    suggestedPhrase: `around ${clockPhrase(best.estHour, best.estMinute)}`,
  };
}

/** The offer for the day a given local date falls on. */
export function outreachTimeOfferFor(date: Date): OutreachTimeOffer {
  return buildOutreachTimeOffer(date.getDay() as DayOfWeek);
}

const DAY_LABELS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

/**
 * The block Heather reads before agreeing a callback or a scheduled text.
 *
 * Covers today and the next three days so she can answer "how about Thursday?"
 * without another lookup. Phrased as guidance rather than data so it survives
 * being dropped into a prompt whole.
 */
export function buildOutreachTimingPromptBlock(
  now: Date = new Date(),
  language: 'en' | 'es' = 'en',
  options?: {
    /**
     * ED-discharge lane (P0-3, Sept 28): this block is shown before identity is
     * confirmed, so on ED it says "patients we call" rather than
     * "post-discharge patients". Omitted = today's text, byte for byte.
     */
    protocol?: 'hf' | 'ed_discharge';
  }
): string {
  const edLane = options?.protocol === 'ed_discharge';
  const days: string[] = [];
  for (let offset = 0; offset < 4; offset += 1) {
    const date = new Date(now);
    date.setDate(date.getDate() + offset);
    const offer = outreachTimeOfferFor(date);
    const label = offset === 0 ? 'Today' : offset === 1 ? 'Tomorrow' : DAY_LABELS[offer.day];
    days.push(`- ${label} (${DAY_LABELS[offer.day]}): ${offer.windowPhrase}, best ${offer.suggestedPhrase}`);
  }

  if (language === 'es') {
    return [
      '=== MEJORES HORARIOS PARA CONTACTAR (referencia) ===',
      edLane
        ? 'Franjas con mayor tasa de contacto para los pacientes que llamamos (promedio del programa, no de este paciente):'
        : 'Franjas con mayor tasa de contacto para pacientes despues del alta (promedio del programa, no de este paciente):',
      ...days,
      'Como usarlo: cuando acuerden una llamada o un mensaje, ofrece la franja de ese dia en lenguaje natural',
      '("a la mayoria le funciona bien entre las 5 y las 8 de la tarde — ¿le sirve?"). Si el paciente prefiere otro',
      'horario, acepta el suyo sin insistir y agenda esa hora. Si no tiene preferencia, usa la mejor hora sugerida.',
      'Nunca presentes esto como una regla medica ni como algo especifico de su caso.',
    ].join('\n');
  }

  return [
    '=== BEST TIMES TO REACH PATIENTS (reference) ===',
    edLane
      ? 'Highest pickup windows for the patients we call (program-wide average, not this patient\'s own history):'
      : 'Highest pickup windows for post-discharge patients (program-wide average, not this patient\'s own history):',
    ...days,
    'How to use this: when you agree a call or a text, offer that day\'s window conversationally',
    '("most people find between 5pm and 8pm works well — does that suit you?"). If the patient wants a',
    'different time, take theirs without pushing back and schedule it. If they have no preference, use the',
    'best suggested time. Never present this as a medical rule or as something specific to them.',
  ].join('\n');
}
