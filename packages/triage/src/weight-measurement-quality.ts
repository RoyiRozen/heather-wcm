/**
 * Weight measurement quality (CTP #3 Block 2.2, 2026-08-25).
 *
 * Jeanette, Aug 21, describing a patient who reported six pounds up overnight:
 * "she had on her robe and was holding a cup of coffee." The number was real.
 * The measurement was not comparable to yesterday's.
 *
 * The rule that follows from that story, and the one thing this module must
 * not get wrong: a nonstandard reading STILL ESCALATES per tier. Heather is
 * not qualified to discount a weight because the patient wore a bathrobe, and
 * a system that silently downgrades alerts on self-reported technique is worse
 * than one that never asks. What changes is that the alert carries the caveat,
 * so the care team spends thirty seconds instead of a home visit.
 *
 * Asked ONCE per call, and only when it can change what the team does: on a
 * tier-crossing reading, or the patient's first reported weight.
 *
 * Pure functions — no DB, no model.
 */

export const MEASUREMENT_QUALITIES = ['standard', 'nonstandard', 'unknown'] as const;
export type MeasurementQuality = (typeof MEASUREMENT_QUALITIES)[number];

/** The one question. Concrete conditions, because "did you weigh properly?" is unanswerable. */
export function buildMeasurementQualityQuestion(language: 'en' | 'es' = 'en'): string {
  return language === 'es'
    ? '¿Cómo se pesó — la misma báscula de siempre, en la mañana antes del desayuno, con ropa ligera?'
    : 'How did you weigh yourself — same scale as usual, in the morning before breakfast, light clothes?';
}

/**
 * Should Heather ask about technique on this reading?
 *
 * Only when the answer could change the care team's read: a reading that
 * crosses an alert tier, or the first weight we have ever had from them. Never
 * twice in one call.
 */
export function shouldAskMeasurementQuality(input: {
  crossesTier: boolean;
  isFirstReportedWeight: boolean;
  alreadyAskedThisCall: boolean;
}): boolean {
  if (input.alreadyAskedThisCall) return false;
  return input.crossesTier || input.isFirstReportedWeight;
}

const NONSTANDARD_PATTERNS: RegExp[] = [
  // Clothing and what they were carrying — Jeanette's robe and coffee cup.
  /\b(robe|bathrobe|coat|jacket|boots|shoes|sweater|jeans)\b/i,
  /\b(holding|carrying|had)\b[^.]{0,25}\b(cup|coffee|mug|glass|bag|phone|baby|dog|cat)\b/i,
  /\b(dressed|fully clothed|street clothes|all my clothes)\b/i,
  // A different scale, or someone else's.
  /\b(different|another|new|neighbou?r'?s?|friend'?s?|doctor'?s?|gym|store)\s+scale\b/i,
  /\bborrowed\b[^.]{0,20}\bscale\b/i,
  // Wrong time of day, or after eating.
  /\b(afternoon|evening|night|after (?:lunch|dinner|eating|breakfast)|before bed|at night)\b/i,
  /\b(just ate|had (?:lunch|dinner|breakfast)|after (?:a )?meal)\b/i,
  // Explicit negation of the standard conditions.
  /\bnot\b[^.]{0,20}\b(same scale|the morning|before breakfast)\b/i,
];

const STANDARD_PATTERNS: RegExp[] = [
  /\b(same scale|my scale|usual scale|the one I always use)\b/i,
  /\b(this morning|in the morning|first thing)\b/i,
  /\b(before (?:breakfast|eating|I ate)|empty stomach|fasting)\b/i,
  /\b(light clothes|pajamas|pyjamas|underwear|nothing on|just my (?:nightgown|pajamas))\b/i,
  /\b(yes|yeah|yep|same as always|like always|the usual|correcto|igual que siempre)\b/i,
  /\b(misma báscula|en la mañana|antes del desayuno|ropa ligera)\b/i,
];

/**
 * Classify the patient's answer.
 *
 * Asymmetric on purpose: ANY nonstandard signal wins, even alongside a
 * standard one ("same scale, but I was in my robe" is nonstandard). A caveat
 * that is wrongly attached costs the care team a glance; one that is wrongly
 * dropped costs them the reason the number looked alarming.
 */
export function classifyMeasurementQuality(answer: string | null | undefined): {
  quality: MeasurementQuality;
  note: string;
} {
  const text = (answer ?? '').trim();
  if (!text) return { quality: 'unknown', note: '' };

  const nonstandard = NONSTANDARD_PATTERNS.some((pattern) => pattern.test(text));
  if (nonstandard) {
    return { quality: 'nonstandard', note: text.slice(0, 200) };
  }
  if (STANDARD_PATTERNS.some((pattern) => pattern.test(text))) {
    return { quality: 'standard', note: text.slice(0, 200) };
  }
  // An answer we cannot read is `unknown`, never `standard` — absence of a
  // problem word is not evidence the weigh-in was clean.
  return { quality: 'unknown', note: text.slice(0, 200) };
}

/**
 * The caveat appended to the alert text. Empty for standard/unknown: a note
 * that says "technique unknown" on every alert trains the team to ignore the
 * line entirely.
 */
export function buildMeasurementCaveat(
  quality: MeasurementQuality,
  note: string,
  language: 'en' | 'es' = 'en'
): string {
  if (quality !== 'nonstandard') return '';
  const detail = note.trim();
  if (language === 'es') {
    return detail
      ? ` (peso tomado en condiciones distintas a las habituales: "${detail}")`
      : ' (peso tomado en condiciones distintas a las habituales)';
  }
  return detail
    ? ` (weighed under different conditions than usual: "${detail}")`
    : ' (weighed under different conditions than usual)';
}

/** Dashboard label. `unknown` reads as not asked, never as a problem. */
export const MEASUREMENT_QUALITY_LABELS: Record<MeasurementQuality, string> = {
  standard: 'standard weigh-in',
  nonstandard: 'nonstandard weigh-in',
  unknown: 'weigh-in conditions not asked',
};

/**
 * Prompt block (flag ON only). States the confirm-once rule and the technique
 * question, and — critically — tells Heather she may not discount the number.
 */
export function buildWeightQualityBlock(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return [
      '=== CÓMO SE PESÓ ===',
      '- Confirme un peso UNA sola vez. Si repite el número y el paciente dice que sí, ya está — nunca vuelva a pedirlo en la misma llamada.',
      `- Solo cuando el peso cruza un umbral o es el primero que tenemos, haga UNA pregunta: "${buildMeasurementQualityQuestion('es')}"`,
      '- Registre la respuesta, pero NUNCA descarte el número por cómo se pesó. El equipo de cuidado decide eso, no usted.',
      '- Si hoy no hay peso y el último es de hace más de un día, pídale que se pese mañana por la mañana y dígale que usted volverá a llamar por ese número.',
    ].join('\n');
  }
  return [
    '=== HOW THE WEIGHT WAS TAKEN ===',
    '- Confirm a weight ONCE. Repeat the number back, and if they say yes, it is accepted — never ask for it again in the same call.',
    `- Only when the weight crosses an alert threshold or it is the first weight we have from them, ask ONE question: "${buildMeasurementQualityQuestion('en')}"`,
    '- Record what they say, but NEVER discount the number because of how they weighed. That judgement belongs to the care team, not to you. A weight that crosses a threshold is still reported, robe or no robe.',
    '- If there is no weight today and the last one is more than a day old, ask them to weigh tomorrow morning and tell them YOU will check back for the number — do not leave it to them to call in.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// No weight today → Heather books the recheck herself
// ---------------------------------------------------------------------------

/**
 * When there is no weight on this call and the last reading is stale, Heather
 * does NOT leave it to the patient to call in with tomorrow's number. She asks
 * them to weigh, and the system books the check itself.
 *
 * The standing test from the plan: does this ask the patient to do something,
 * or do something for them? Booking the follow-up is the difference.
 */
export const NO_WEIGHT_STALE_HOURS = 24;

export interface NextMorningCheckDecision {
  schedule: boolean;
  /** Local-morning slot for the recheck, or null when nothing is booked. */
  scheduledAt: Date | null;
  reason: string;
  /** What Heather says, so the patient knows SHE is coming back for it. */
  speakToPatient: string;
}

/**
 * Decide whether to book tomorrow's weight check.
 *
 * Pure: the caller does the scheduling through
 * patientProtocolRepository.addTouchpointToProtocol, which keeps the daily
 * call cap, calling-window clamp, and opt-out checks in their single place.
 */
export function decideNextMorningWeightCheck(input: {
  weightReportedThisCall: boolean;
  lastWeightAt: Date | string | null | undefined;
  now: Date;
  /** Patient-local hour to place the check at (default 9am). */
  morningHour?: number;
  language?: 'en' | 'es';
}): NextMorningCheckDecision {
  const language = input.language ?? 'en';
  const noop = (reason: string): NextMorningCheckDecision => ({
    schedule: false,
    scheduledAt: null,
    reason,
    speakToPatient: '',
  });

  if (input.weightReportedThisCall) return noop('weight_reported_this_call');

  const last = input.lastWeightAt ? new Date(input.lastWeightAt) : null;
  const lastIsFresh =
    last != null &&
    !Number.isNaN(last.getTime()) &&
    input.now.getTime() - last.getTime() < NO_WEIGHT_STALE_HOURS * 60 * 60 * 1000;
  if (lastIsFresh) return noop('recent_weight_on_file');

  const scheduledAt = new Date(input.now);
  scheduledAt.setDate(scheduledAt.getDate() + 1);
  scheduledAt.setHours(input.morningHour ?? 9, 0, 0, 0);

  return {
    schedule: true,
    scheduledAt,
    reason: 'no weight on file',
    speakToPatient:
      language === 'es'
        ? 'Péselo mañana por la mañana, antes del desayuno, y yo le llamo mañana para ese número.'
        : "Weigh yourself tomorrow morning, before breakfast — I'll check in tomorrow for the number.",
  };
}
