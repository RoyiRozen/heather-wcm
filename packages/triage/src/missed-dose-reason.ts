/**
 * Why the dose was missed (CTP #3 Block 2.3, 2026-08-25).
 *
 * Kay, CTP case management, Aug 21: "I wanna know if they missed it because
 * they need a refill, or they missed it because they forgot... if there
 * becomes a pattern of missing their meds, is there some beginnings of
 * Alzheimer's or dementia... that question seems very benign but can be very
 * telling."
 *
 * Two things follow, and the second one is a guardrail:
 *
 * 1. The reason changes what the care team DOES. "Ran out" is a refill task
 *    (Wave 5 routes it). "Side effect" is a prescriber conversation. "Told to
 *    hold" is not non-adherence at all. Recording only `taken: false` throws
 *    that away.
 *
 * 2. Heather NEVER draws Kay's inference. A repeated "I forgot" is reported as
 *    exactly that — a count of what the patient said, with dates — and never
 *    as memory, cognition, or dementia. Kay is a nurse reading a pattern; a
 *    voice agent writing "possible cognitive decline" into a chart is a
 *    different and much worse thing. The tests pin the forbidden words.
 *
 * This taxonomy is a SUPERSET of MEDICATION_ACCESS_REASONS (the supply-barrier
 * list that already exists): every access reason maps onto one of these, so
 * the existing refill machinery keeps working unchanged.
 */

import {
  type MedicationAccessReason,
  isMedicationAccessReason,
} from './medication-access';

export const MISSED_DOSE_REASONS = [
  'forgot',
  'ran_out_needs_refill',
  'never_picked_up',
  'side_effect',
  'cost_or_insurance',
  'clinician_told_to_hold',
  'confused_about_instructions',
  'other',
] as const;
export type MissedDoseReason = (typeof MISSED_DOSE_REASONS)[number];

export function isMissedDoseReason(value: unknown): value is MissedDoseReason {
  return typeof value === 'string' && (MISSED_DOSE_REASONS as readonly string[]).includes(value);
}

/** How the care team reads each reason on an alert. */
export const MISSED_DOSE_REASON_LABELS: Record<MissedDoseReason, string> = {
  forgot: 'forgot',
  ran_out_needs_refill: 'ran out, needs refill',
  never_picked_up: 'never picked up from the pharmacy',
  side_effect: 'side effect',
  cost_or_insurance: 'cost or insurance',
  clinician_told_to_hold: 'a clinician told them to hold it',
  confused_about_instructions: 'unclear on the instructions',
  other: 'other',
};

/**
 * The supply-barrier reasons that already drive the refill path. Kept as a
 * mapping rather than a rewrite so `notTakenReason` consumers are untouched.
 */
export function toMedicationAccessReason(
  reason: MissedDoseReason
): MedicationAccessReason | null {
  switch (reason) {
    case 'ran_out_needs_refill':
    case 'never_picked_up':
      return 'other';
    case 'cost_or_insurance':
      return 'cost';
    default:
      return null;
  }
}

/** Does this reason mean the patient has no medicine in hand? (Wave 5 routes these.) */
export function isSupplyBarrier(reason: MissedDoseReason): boolean {
  return reason === 'ran_out_needs_refill' || reason === 'never_picked_up';
}

/** The ONE open question. Not a menu — a menu gets the first option every time. */
export function buildMissedDoseQuestion(language: 'en' | 'es' = 'en'): string {
  return language === 'es' ? '¿Qué se lo impidió?' : 'What got in the way?';
}

const REASON_PATTERNS: Array<{ reason: MissedDoseReason; patterns: RegExp[] }> = [
  // Order matters: the specific supply stories must beat the generic "forgot".
  {
    reason: 'ran_out_needs_refill',
    patterns: [
      /\b(ran out|run out|out of (?:it|them|my)|none left|empty|finished (?:it|them)|no more)\b/i,
      // NOTE: no trailing \b — JS word boundaries are ASCII-only, so "\b"
      // after "ó" never matches ("se me acabó" would silently fall through).
      /\b(?:se me acab(?:ó|o)|no me queda)/i,
    ],
  },
  {
    reason: 'never_picked_up',
    patterns: [
      /\b(never picked (?:it|them) up|haven'?t picked (?:it|them) up|still at the pharmacy|didn'?t pick (?:it|them) up)\b/i,
      /\b(?:no (?:lo|la|los|las) recog(?:í|i))/i,
    ],
  },
  {
    reason: 'cost_or_insurance',
    patterns: [
      /\b(too expensive|can'?t afford|couldn'?t afford|cost|copay|co-pay|insurance (?:denied|wouldn'?t|didn'?t)|not covered)\b/i,
      /\b(?:muy caro|no puedo pagar|el seguro)\b/i,
    ],
  },
  {
    reason: 'side_effect',
    patterns: [
      /\b(makes? me|made me|gives? me|upset(?:s)? my)\b[^.]{0,30}\b(sick|dizzy|nauseous|tired|pee|urinate|bathroom|stomach|cough|cramps?)\b/i,
      /\b(side effects?|didn'?t agree with me|hurts? my)\b/i,
      /\b(?:me da|me hace)\b[^.]{0,25}(?:mareo|náuseas|sueño|orinar)/i,
    ],
  },
  {
    reason: 'clinician_told_to_hold',
    patterns: [
      /\b(doctor|cardiologist|nurse|they|clinic|hospital|pharmacist)\b[^.]{0,30}\b(told me to (?:stop|hold|skip)|said (?:to )?(?:stop|hold|skip)|took me off)\b/i,
      /\b(on hold until|holding it until|waiting (?:on|for) (?:a|the) (?:new )?dose)\b/i,
      /(?:el médico|el doctor|la enfermera)[^.]{0,30}me dijo que (?:parara|suspendiera)/i,
    ],
  },
  {
    reason: 'confused_about_instructions',
    patterns: [
      /\b(not sure|wasn'?t sure|don'?t know)\b[^.]{0,30}\b(when|how|which|whether|if I (?:should|was)|dose)\b/i,
      /\b(confus(?:ed|ing)|mixed up|didn'?t understand|unclear)\b/i,
      /\b(?:no entend(?:í|i)|no estaba segur)/i,
    ],
  },
  {
    reason: 'forgot',
    patterns: [
      /\b(forgot|forget|slipped my mind|lost track|didn'?t remember|wasn'?t thinking)\b/i,
      /\b(?:se me olvid(?:ó|o)|me olvid(?:é|e))/i,
    ],
  },
];

/**
 * Map the patient's answer onto a reason.
 *
 * Unmapped answers become `other` WITH the quote — never `forgot`. Defaulting
 * an unclear answer to "forgot" is what would manufacture Kay's pattern out of
 * nothing.
 */
export function classifyMissedDoseReason(answer: string | null | undefined): {
  reason: MissedDoseReason;
  note: string;
} {
  const text = (answer ?? '').trim();
  if (!text) return { reason: 'other', note: '' };
  for (const { reason, patterns } of REASON_PATTERNS) {
    if (patterns.some((pattern) => pattern.test(text))) {
      return { reason, note: text.slice(0, 240) };
    }
  }
  return { reason: 'other', note: text.slice(0, 240) };
}

/**
 * The alert's first line. The reason leads, because it is what decides the
 * next action: "Missed furosemide, reason: side effect (urination when out)".
 */
export function buildMissedDoseAlertLine(input: {
  medicationName: string;
  reason: MissedDoseReason;
  note?: string | null;
}): string {
  const label = MISSED_DOSE_REASON_LABELS[input.reason];
  const detail = input.note?.trim();
  const suffix = detail && input.reason !== 'other' ? ` (${detail})` : detail ? ` ("${detail}")` : '';
  return `Missed ${input.medicationName}, reason: ${label}${suffix}`;
}

/** Carried into the next call so Heather follows up on the barrier, not the dose. */
export function buildMissedDoseFollowUp(input: {
  medicationName: string;
  reason: MissedDoseReason;
  language?: 'en' | 'es';
}): string {
  const en = input.language !== 'es';
  const med = input.medicationName;
  switch (input.reason) {
    case 'ran_out_needs_refill':
    case 'never_picked_up':
      return en
        ? `Last time you were out of ${med}. Did it reach you?`
        : `La última vez se le había acabado ${med}. ¿Ya le llegó?`;
    case 'side_effect':
      return en
        ? `Last time ${med} was hard to take. How has it gone since?`
        : `La última vez ${med} le costaba tomarlo. ¿Cómo le ha ido desde entonces?`;
    case 'cost_or_insurance':
      return en
        ? `Last time cost was in the way for ${med}. Where does that stand?`
        : `La última vez el costo fue un obstáculo para ${med}. ¿Cómo va eso?`;
    case 'clinician_told_to_hold':
      return en
        ? `Last time you were holding ${med} on your doctor's word. Have you heard back?`
        : `La última vez tenía ${med} en pausa por indicación de su médico. ¿Ya le respondieron?`;
    case 'confused_about_instructions':
      return en
        ? `Last time the instructions for ${med} were unclear. Is that sorted now?`
        : `La última vez las indicaciones de ${med} no estaban claras. ¿Ya quedó claro?`;
    case 'forgot':
      return en
        ? `Last time ${med} was easy to lose track of. How has it gone this week?`
        : `La última vez era fácil perder la cuenta con ${med}. ¿Cómo le ha ido esta semana?`;
    default:
      return en
        ? `Last time there was trouble taking ${med}. How has it gone since?`
        : `La última vez hubo problemas para tomar ${med}. ¿Cómo le ha ido desde entonces?`;
  }
}

// ---------------------------------------------------------------------------
// The pattern note — a count, never a diagnosis
// ---------------------------------------------------------------------------

/** Fires at 3 of the last 4 calls, per the plan. */
export const FORGOT_PATTERN_THRESHOLD = 3;
export const FORGOT_PATTERN_WINDOW = 4;

/**
 * Words this note may never contain. Kay may reason about early dementia from
 * a pattern of forgetting; Heather reports the pattern and stops. Pinned by
 * test, not by good intentions.
 */
export const PATTERN_FORBIDDEN_WORDS = [
  'memory',
  'memories',
  'dementia',
  'alzheimer',
  "alzheimer's",
  'cognitive',
  'cognition',
  'confusion',
  'decline',
  'impairment',
] as const;

export interface ForgotPatternDecision {
  raise: boolean;
  /** Care-team item text — a count and dates, nothing inferred. */
  text: string;
  dates: string[];
}

/**
 * Should a care-team item be raised for repeated "I forgot"?
 *
 * `recentCalls` is newest-first; only the last FORGOT_PATTERN_WINDOW are
 * considered. The output states what the patient said and when. Whether that
 * means anything clinically is the care team's call — which is exactly how Kay
 * described her own reasoning.
 */
export function evaluateForgotPattern(
  recentCalls: Array<{ reason: MissedDoseReason | null; date: Date | string }>
): ForgotPatternDecision {
  const window = recentCalls.slice(0, FORGOT_PATTERN_WINDOW);
  const forgot = window.filter((call) => call.reason === 'forgot');
  if (forgot.length < FORGOT_PATTERN_THRESHOLD) {
    return { raise: false, text: '', dates: [] };
  }
  const dates = forgot.map((call) => {
    const date = call.date instanceof Date ? call.date : new Date(call.date);
    return Number.isNaN(date.getTime()) ? String(call.date) : date.toISOString().slice(0, 10);
  });
  return {
    raise: true,
    dates,
    text: `Pattern: missed doses reported as forgotten on ${forgot.length} of the last ${window.length} calls (${dates.join(', ')}).`,
  };
}

/** Prompt block (flag ON only). */
export function buildMissedDoseReasonBlock(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return [
      '=== POR QUÉ SE PERDIÓ LA DOSIS ===',
      `- Cuando una dosis se omitió o se puso en pausa, haga UNA pregunta abierta: "${buildMissedDoseQuestion('es')}" Registre la respuesta con log_medication_adherence.`,
      '- UNA sola pregunta de seguimiento por medicamento. No insista ni pregunte de otra forma.',
      '- Nunca juzgue ni sermonee: el motivo sirve para que el equipo resuelva el obstáculo, no para culpar al paciente.',
    ].join('\n');
  }
  return [
    '=== WHY THE DOSE WAS MISSED ===',
    `- When a dose was missed or held, ask ONE open question: "${buildMissedDoseQuestion('en')}" Record the answer with log_medication_adherence.`,
    '- Ask at most ONE follow-up about the reason for the same medicine. Do not push, and do not re-ask it in another form.',
    '- Never judge or lecture. The reason exists so the care team can remove the barrier — running out is a refill task, a side effect is a prescriber conversation, and being told to hold it is not a missed dose at all.',
    '- Report what they said. Never interpret repeated forgetting as anything about the patient beyond the words they used.',
  ].join('\n');
}

/** Re-exported so callers can keep one import for both taxonomies. */
export { isMedicationAccessReason };
