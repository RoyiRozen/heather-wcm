/**
 * Hard cap on patient phone-call length (LLM cost plan 2026-09-29, item 1.7).
 *
 * A stuck realtime session keeps re-reading a growing context, and Twilio's
 * own default limit is 4 hours. Royi set the cap at 40 minutes (2026-09-29):
 * the longest real call in the preceding month was 26.5 minutes, Twilio's p99
 * 26.4 minutes, so a real conversation keeps a wide margin.
 *
 * Layers, outermost last:
 *   1. At cap minus 60 s Heather says CALL_CAP_GOODBYE_LINES (one pinned turn,
 *      only once the line is idle), then the normal end path hangs up.
 *   2. At cap minus 10 s the session ends even if the goodbye never landed.
 *   3. Twilio `timeLimit` = the cap on every outbound call.
 *
 * VOICE_MAX_CALL_SECONDS overrides the cap (600 to 14400; anything else falls
 * back to the default). 14400 = Twilio's own default, i.e. effectively off.
 */

export const DEFAULT_VOICE_MAX_CALL_SECONDS = 40 * 60;
export const MIN_VOICE_MAX_CALL_SECONDS = 10 * 60;
/** Twilio's maximum (and default) `timeLimit`. */
export const MAX_VOICE_MAX_CALL_SECONDS = 4 * 60 * 60;

/** Heather starts her goodbye this long before the cap. */
export const CALL_CAP_GOODBYE_LEAD_MS = 60_000;
/** The session closes this long before the cap if the goodbye never finished. */
export const CALL_CAP_BACKSTOP_LEAD_MS = 10_000;
/** How often to re-check for an idle line before the goodbye. */
export const CALL_CAP_GOODBYE_RETRY_MS = 2_000;

export function getVoiceMaxCallSeconds(env: Record<string, string | undefined> = process.env): number {
  const raw = env.VOICE_MAX_CALL_SECONDS?.trim();
  if (!raw) return DEFAULT_VOICE_MAX_CALL_SECONDS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_VOICE_MAX_CALL_SECONDS || value > MAX_VOICE_MAX_CALL_SECONDS) {
    return DEFAULT_VOICE_MAX_CALL_SECONDS;
  }
  return value;
}

/** Epoch ms for each step, from when the call's media stream started. */
export function computeCallCapSchedule(
  startedAtMs: number,
  capSeconds: number = getVoiceMaxCallSeconds()
): { goodbyeAtMs: number; backstopAtMs: number; capAtMs: number } {
  const capAtMs = startedAtMs + capSeconds * 1000;
  return {
    goodbyeAtMs: capAtMs - CALL_CAP_GOODBYE_LEAD_MS,
    backstopAtMs: capAtMs - CALL_CAP_BACKSTOP_LEAD_MS,
    capAtMs,
  };
}

/**
 * Fixed patient-facing goodbye. PENDING CLINICAL REVIEW like every other fixed
 * line Heather speaks; change the wording here and nowhere else.
 */
export const CALL_CAP_GOODBYE_LINES: Record<'en' | 'es', string> = {
  en:
    "I'm sorry to stop here, but we've reached the time limit for this call. " +
    "If anything is worrying you, please call your doctor, and if it's an emergency, call 9-1-1. " +
    'Thank you for talking with me. Goodbye.',
  es:
    'Disculpe que tenga que parar aquí, pero llegamos al límite de tiempo de esta llamada. ' +
    'Si algo le preocupa, llame a su médico, y si es una emergencia, llame al 9-1-1. ' +
    'Gracias por hablar conmigo. Adiós.',
};

/** One pinned turn: say the line and nothing else. */
export function buildCallCapGoodbyeInstruction(language: 'en' | 'es'): string {
  const line = CALL_CAP_GOODBYE_LINES[language];
  return language === 'es'
    ? `La llamada llegó a su límite de tiempo. Di exactamente y solo esto, con calma y amabilidad: "${line}" No agregues nada más y no hagas preguntas.`
    : `The call has reached its time limit. Say exactly and only this, calmly and kindly: "${line}" Add nothing else and ask no questions.`;
}
