/**
 * Carrier / device call screening (Block 13, 2026-08-18).
 *
 * Kay (Aug 12): ~50% of CTP patients have call screening on — the carrier or
 * the phone answers first with "please say your name and the reason for your
 * call", the patient hears the recorded answer, and only then decides to pick
 * up. Heather waits for the callee to speak first (caller-first mode), so that
 * screening prompt arrives as her FIRST "user" turn. If she replies with the
 * normal opening ("Hi, I'm Heather… is now a good time?") the screener plays a
 * question to the patient, not a name — and the call is declined or dropped.
 *
 * Two layers, both cheap:
 *  1. Prompt: the caller-first block tells Heather that if the first thing she
 *     hears is an automated screening prompt, she announces herself with the
 *     exact line below and then WAITS for a person.
 *  2. Deterministic: the transcript handler runs `detectCarrierScreeningPrompt`
 *     on the first user turns. A hit is logged as `voice.screening.encountered`
 *     (with the matched phrase, so the detector can be tuned from real
 *     encounters) and pins the announcement as a one-shot per-turn instruction,
 *     so the reply does not depend on the model noticing.
 *
 * The announcement names the program and the patient's FIRST NAME. That is a
 * deliberate, narrow exception to the pre-identity PHI rule: the screener
 * asks "who is calling and for whom", and without a name the patient never
 * connects. Nothing clinical is said. If the screener still routes to
 * voicemail, the existing voicemail flow (AMD → buildVoicemailTwiml) applies.
 */

/**
 * Phrases the screening layer speaks. Google Call Screen / Pixel, carrier
 * "call screening", and the common third-party apps all say a close variant of
 * "say your name and the reason for your call". Kept as a list of anchored
 * regexes rather than one blob so a real transcript can be matched to the
 * pattern that fired.
 */
const SCREENING_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'say_name_and_reason', re: /\b(?:please\s+)?(?:say|state|tell (?:me|us)|leave)\s+(?:your\s+)?name\s+(?:and\s+(?:the\s+)?reason\s+(?:for\s+(?:your|the)\s+call|(?:you'?re|you are)\s+calling))/i },
  { id: 'who_is_calling_and_why', re: /\bwho(?:'s| is)\s+calling\s+and\s+(?:why|the\s+reason|what\s+(?:it'?s|this is)\s+(?:about|regarding))/i },
  { id: 'reason_for_your_call', re: /\b(?:the\s+)?reason\s+for\s+(?:your|the)\s+call\b/i },
  { id: 'call_screen_named', re: /\b(?:call\s+screen(?:ing)?|screening\s+(?:this|your)\s+call|the person you(?:'re| are) calling (?:will|can) (?:hear|see))\b/i },
  { id: 'recording_your_name', re: /\b(?:record(?:ing)?|repeat)\s+your\s+name\b/i },
  { id: 'after_the_tone_name', re: /\bafter the (?:tone|beep),?\s+(?:please\s+)?(?:say|state)\s+(?:your\s+)?name\b/i },
  { id: 'who_may_i_say_is_calling', re: /\bwho\s+(?:may|can|should)\s+i\s+say\s+is\s+calling\b/i },
  { id: 'es_diga_su_nombre_y_motivo', re: /\b(?:por favor\s+)?(?:diga|indique|deje)\s+su\s+nombre\s+y\s+(?:el\s+)?motivo\s+de\s+(?:su|la)\s+llamada\b/i },
];

export type ScreeningDetection = { detected: boolean; pattern: string | null; excerpt: string | null };

export function detectCarrierScreeningPrompt(text: string | null | undefined): ScreeningDetection {
  if (!text || !text.trim()) return { detected: false, pattern: null, excerpt: null };
  const normalized = text.replace(/\s+/g, ' ').trim();
  for (const { id, re } of SCREENING_PATTERNS) {
    const m = re.exec(normalized);
    if (m) {
      const start = Math.max(0, m.index - 30);
      return { detected: true, pattern: id, excerpt: normalized.slice(start, m.index + m[0].length + 30) };
    }
  }
  return { detected: false, pattern: null, excerpt: null };
}

/**
 * Only the FIRST couple of user turns can be a screener; after a person has
 * been talking, "the reason for your call" is just conversation.
 */
export const SCREENING_DETECTION_MAX_USER_TURNS = 2;

export type ScreeningAnnouncementOptions = {
  patientFirstName?: string | null;
  /** Program the announcement names. Default is the CTP program per the Aug 18 plan. */
  programName?: string | null;
  /**
   * ED-discharge lane (P0-3, Sept 28): the announcement names no program (the
   * default is the CTP heart-failure program) and no patient — a screener hears
   * it before anyone's identity is confirmed. Omitted / 'hf' = today's line.
   */
  protocol?: 'hf' | 'ed_discharge';
};

const DEFAULT_PROGRAM_NAME = {
  en: 'the Community Tele-Paramedicine program at NewYork-Presbyterian',
  es: 'el programa de Tele-Paramedicina Comunitaria de NewYork-Presbyterian',
};

/** The exact line Heather speaks to a screener. */
export function buildScreeningAnnouncement(language: 'en' | 'es', options: ScreeningAnnouncementOptions = {}): string {
  if (options.protocol === 'ed_discharge') {
    return language === 'es'
      ? 'Soy Heather, llamando de parte de su equipo de atención.'
      : 'This is Heather, calling on behalf of your care team.';
  }
  const first = options.patientFirstName?.trim();
  const program = options.programName?.trim() || DEFAULT_PROGRAM_NAME[language];
  if (language === 'es') {
    return first
      ? `Soy Heather, la compañera de cuidado de ${program}, llamando para ${first}.`
      : `Soy Heather, la compañera de cuidado de ${program}.`;
  }
  return first
    ? `This is Heather, the care companion from ${program}, calling for ${first}.`
    : `This is Heather, the care companion from ${program}.`;
}

/** Prompt-level rule appended to the caller-first block (layer 1). */
export function buildScreeningPromptRule(language: 'en' | 'es', options: ScreeningAnnouncementOptions = {}): string {
  const line = buildScreeningAnnouncement(language, options);
  if (language === 'es') {
    return `SI EL PRIMER TURNO ES UN CONTESTADOR DE FILTRO DE LLAMADAS (una voz automática que pide "diga su nombre y el motivo de su llamada", "¿quién llama?", etc.): NO uses la apertura normal. Di exactamente: "${line}" Luego cállate y espera a que conteste una persona; cuando una persona hable, entonces usa la apertura normal. Si te pasa al buzón de voz, deja el mensaje de buzón habitual.`;
  }
  return `IF THE FIRST TURN IS A CALL-SCREENING PROMPT (an automated voice asking "please say your name and the reason for your call", "who's calling", etc.): do NOT use the normal opening. Say exactly: "${line}" Then stop and wait for a person to come on; when a person speaks, use the normal opening. If it routes you to voicemail instead, leave the usual voicemail message.`;
}

/**
 * One-shot per-turn instruction pinned when the detector fires (layer 2). Says
 * the announcement and nothing else, then waits.
 */
export function buildScreeningOneShotInstruction(language: 'en' | 'es', options: ScreeningAnnouncementOptions = {}): string {
  const line = buildScreeningAnnouncement(language, options);
  return language === 'es'
    ? `La llamada está siendo filtrada por un contestador automático. Di exactamente y solo esto, con calma y claridad: "${line}" No agregues nada más. Luego espera en silencio a que conteste una persona.`
    : `The call is being screened by an automated assistant. Say exactly and only this, calmly and clearly: "${line}" Add nothing else. Then wait silently for a person to come on the line.`;
}
