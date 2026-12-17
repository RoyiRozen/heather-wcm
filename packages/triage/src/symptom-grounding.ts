/**
 * Symptom grounding + assessment state (CTP #3 Block 1.3, 2026-08-23).
 *
 * Two failures from the Aug 21 CTP test calls, both of the same family —
 * Heather recorded things the patient never said:
 *
 *   (a) The open alert read "Kay reported dizziness and leg swelling."
 *       Kay: "Did you add dizziness? Because I didn't say dizziness."
 *   (b) Heather asked "Are you having any shortness of breath right now? Is it
 *       new or..." The patient said "Hello?" — and the dashboard recorded
 *       shortness of breath "new or worse than usual". Royi: "So this one is
 *       not right." On Nadine's call the patient said SOB was "the same" and it
 *       was recorded as "worse than baseline".
 *
 * The rule this module enforces: a symptom may be persisted only when the
 * patient's own words for it appear in the patient turns of THIS call, and an
 * unanswered question is `not_assessed` — never a positive finding.
 *
 * Pure functions, no DB and no model: the same validator runs on the live tool
 * path and on recorded transcripts in tests.
 */

/**
 * How a symptom compares with the patient's baseline. `not_assessed` is the
 * new member and the point of the block: it is what an unanswered question
 * produces, and it can never justify an escalation or render as a positive.
 */
export const SYMPTOM_ASSESSMENT_STATES = [
  'improved',
  'same',
  'worse',
  'new',
  'not_assessed',
] as const;
export type SymptomAssessmentState = (typeof SYMPTOM_ASSESSMENT_STATES)[number];

/** Renders in the dashboard and summaries. `not_assessed` never reads positive. */
export const ASSESSMENT_STATE_LABELS: Record<SymptomAssessmentState, string> = {
  improved: 'better than usual',
  same: 'the same as usual',
  worse: 'worse than usual',
  new: 'new since the last call',
  not_assessed: 'not assessed on this call',
};

// ---------------------------------------------------------------------------
// Quote grounding
// ---------------------------------------------------------------------------

/** Lowercase, strip punctuation, collapse whitespace — comparison only. */
export function normalizeForGrounding(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’“”]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text: string): string[] {
  const normalized = normalizeForGrounding(text);
  return normalized ? normalized.split(' ').filter(Boolean) : [];
}

/**
 * Fraction of the quote's tokens that appear in the patient's turns. Token
 * level, not substring: ASR and the model both paraphrase word order, and a
 * strict substring check would drop true quotes ("swelling in my legs" vs
 * "my legs are swelling").
 */
export function quoteTokenOverlap(quote: string, patientTurns: string[]): number {
  const quoteTokens = tokenize(quote);
  if (quoteTokens.length === 0) return 0;
  const haystack = new Set(tokenize(patientTurns.join(' ')));
  if (haystack.size === 0) return 0;
  let hits = 0;
  for (const token of quoteTokens) {
    if (haystack.has(token)) hits += 1;
  }
  return hits / quoteTokens.length;
}

/** Plan threshold: a quote is grounded at ≥ 0.8 token overlap. */
export const GROUNDING_MIN_TOKEN_OVERLAP = 0.8;

export interface GroundingVerdict {
  grounded: boolean;
  overlap: number;
  /** Set when the verdict is "not grounded" — goes into the log line. */
  reason?: 'empty_quote' | 'no_patient_turns' | 'quote_not_in_transcript';
}

/**
 * Does this quote actually appear in what the patient said on this call?
 *
 * A verbatim substring match short-circuits to grounded; otherwise the token
 * overlap decides. Both are computed on normalized text.
 */
export function isQuoteGroundedInPatientTurns(
  quote: string,
  patientTurns: string[]
): GroundingVerdict {
  const cleanQuote = (quote ?? '').trim();
  if (!cleanQuote) return { grounded: false, overlap: 0, reason: 'empty_quote' };

  const turns = (patientTurns ?? []).filter((turn) => typeof turn === 'string' && turn.trim());
  if (turns.length === 0) {
    return { grounded: false, overlap: 0, reason: 'no_patient_turns' };
  }

  const haystack = normalizeForGrounding(turns.join(' '));
  const needle = normalizeForGrounding(cleanQuote);
  if (needle && haystack.includes(needle)) {
    return { grounded: true, overlap: 1 };
  }

  const overlap = quoteTokenOverlap(cleanQuote, turns);
  return overlap >= GROUNDING_MIN_TOKEN_OVERLAP
    ? { grounded: true, overlap }
    : { grounded: false, overlap, reason: 'quote_not_in_transcript' };
}

/** What the tool tells the model when a symptom is dropped. Plain, not scolding. */
export const UNGROUNDED_SYMPTOM_MESSAGE =
  'Not recorded: the patient did not say that. Only record a symptom the patient stated on this call, in their words. If you think you heard it, ask them directly and record what they answer.';

// ---------------------------------------------------------------------------
// Non-answers → not_assessed
// ---------------------------------------------------------------------------

/** "Hello?", "what?", "huh" — an answer that is not an answer. */
const NON_ANSWER_PATTERNS: RegExp[] = [
  /^(hello|hi|hey|hola)\b[?.!]*$/i,
  /^(what|what's that|sorry|pardon|excuse me|huh|come again|say that again)\b[?.!]*$/i,
  /^(are you (still )?there|can you hear me|you there)\b[?.!]*$/i,
  /^(um+|uh+|hm+|mm+|eh+)\b[?.!]*$/i,
  /^(qué|que|cómo|como|perdón|perdon|mande|bueno)\b[?.!¿]*$/i,
  /^(¿?está ahí\??|¿?me escucha\??)$/i,
];

/**
 * Is this patient turn a non-answer to the question just asked?
 *
 * Deliberately conservative — it decides only that the question was NOT
 * answered, which downgrades to `not_assessed` and triggers one re-ask. It
 * never upgrades anything, so a false positive costs one repeated question and
 * a false negative leaves today's behaviour.
 */
export function isNonAnswer(patientTurn: string | null | undefined): boolean {
  const text = (patientTurn ?? '').trim();
  if (!text) return true; // silence / timeout
  if (NON_ANSWER_PATTERNS.some((pattern) => pattern.test(text))) return true;
  // Very short turns that carry no answer word. "yes"/"no"/"same" are answers.
  const tokens = tokenize(text);
  if (tokens.length === 0) return true;
  if (tokens.length < 3) {
    const ANSWER_WORDS = new Set([
      'yes', 'yeah', 'yep', 'no', 'nope', 'none', 'same', 'better', 'worse',
      'new', 'fine', 'good', 'bad', 'ok', 'okay', 'little', 'lot', 'bit',
      'si', 'sí', 'no', 'igual', 'mejor', 'peor', 'bien', 'mal', 'poco',
    ]);
    return !tokens.some((token) => ANSWER_WORDS.has(token));
  }
  return false;
}

/**
 * Map what the patient said about a symptom onto an assessment state.
 *
 * "Same as usual" / "same as baseline" is `same` — never `worse`. That single
 * mapping is the Nadine bug: she said "it's the same" and the dashboard read
 * "worse than baseline".
 */
export function assessmentStateFromPatientWords(
  words: string | null | undefined,
  fallback: SymptomAssessmentState = 'not_assessed'
): SymptomAssessmentState {
  const text = normalizeForGrounding(words ?? '');
  if (!text) return fallback;
  if (isNonAnswer(words)) return 'not_assessed';

  // Order matters: "not worse" and "no worse than usual" must not read as worse.
  if (/\b(no|not|isn't|is not|nothing)\b[^.]{0,12}\b(worse|different|change|changed)\b/.test(text)) {
    return 'same';
  }
  if (/\b(same|usual|baseline|normal for me|like always|unchanged|igual|como siempre)\b/.test(text)) {
    return 'same';
  }
  if (/\b(worse|worsening|more than usual|harder|heavier|peor)\b/.test(text)) return 'worse';
  if (/\b(better|improving|improved|easier|less|mejor)\b/.test(text)) return 'improved';
  if (/\b(new|started|first time|never before|nuevo|empezó|empezo)\b/.test(text)) return 'new';
  return fallback;
}

// ---------------------------------------------------------------------------
// The gate the tool paths call
// ---------------------------------------------------------------------------

export interface SymptomWriteCandidate {
  symptom: string;
  /** The patient's own words, verbatim from this call. Required. */
  patientQuote: string;
  /** What the model concluded; validated and possibly downgraded. */
  assessment?: SymptomAssessmentState;
}

export type SymptomWriteVerdict =
  | { allowed: true; assessment: SymptomAssessmentState; overlap: number }
  | {
      allowed: false;
      reason: NonNullable<GroundingVerdict['reason']>;
      overlap: number;
      message: string;
    };

/**
 * The single decision point for "may this symptom be persisted?".
 *
 * Never persist an ungrounded symptom; downgrade a positive claim to
 * `not_assessed` when the patient's words do not support it.
 */
export function evaluateSymptomWrite(
  candidate: SymptomWriteCandidate,
  patientTurns: string[]
): SymptomWriteVerdict {
  const verdict = isQuoteGroundedInPatientTurns(candidate.patientQuote, patientTurns);
  if (!verdict.grounded) {
    return {
      allowed: false,
      reason: verdict.reason ?? 'quote_not_in_transcript',
      overlap: verdict.overlap,
      message: UNGROUNDED_SYMPTOM_MESSAGE,
    };
  }

  // The quote is real. Does it support the claimed state? A quote that reads
  // "same as usual" can never be recorded as `worse`.
  const fromWords = assessmentStateFromPatientWords(candidate.patientQuote, candidate.assessment);
  const claimed = candidate.assessment;
  let assessment: SymptomAssessmentState = fromWords;
  if (claimed && claimed !== 'not_assessed') {
    const contradicts =
      (claimed === 'worse' && fromWords === 'same') ||
      (claimed === 'worse' && fromWords === 'improved') ||
      (claimed === 'new' && fromWords === 'same');
    assessment = contradicts ? fromWords : claimed;
  }

  return { allowed: true, assessment, overlap: verdict.overlap };
}

/** Prompt rule shipped with the block (EN/ES), so the model knows the contract. */
export function buildSymptomGroundingBlock(language: 'en' | 'es'): string {
  if (language === 'es') {
    return [
      '=== SOLO REGISTRE LO QUE EL PACIENTE DIJO ===',
      '- Nunca registre un síntoma que el paciente no haya dicho en ESTA llamada. Si no lo dijo, no existe.',
      '- Si hace una pregunta sobre un síntoma y el paciente no la responde (dice "¿hola?", "¿qué?", o no contesta), vuelva a preguntarla UNA vez, en una frase corta. Si sigue sin responder, queda "no evaluado" — nunca lo dé por positivo.',
      '- "Igual que siempre" significa IGUAL, no peor.',
      '- Al registrar un síntoma, use las palabras del paciente tal como las dijo.',
    ].join('\n');
  }
  return [
    '=== ONLY RECORD WHAT THE PATIENT SAID ===',
    '- Never record a symptom the patient did not say on THIS call. If they did not say it, it did not happen.',
    '- If you ask about a symptom and they do not answer it (they say "hello?", "what?", or nothing), ask again ONCE, in one short sentence. If they still do not answer, it stays "not assessed" — never record it as present.',
    '- "Same as usual" means SAME, not worse.',
    '- When you record a symptom, use the patient\'s own words as they said them.',
  ].join('\n');
}
