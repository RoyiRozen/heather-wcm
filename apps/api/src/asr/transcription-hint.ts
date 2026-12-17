/**
 * Transcription hint builder.
 *
 * OpenAI transcription (realtime `audio.input.transcription` and the
 * standalone transcription API) auto-detects language per utterance when no
 * `language` is pinned. On short/noisy telephony audio that auto-detect drifts
 * — utterances come back in random languages or as hallucinated filler — which
 * is exactly the transcript corruption seen in the review/admin views.
 *
 * This module derives a stable `{ language, prompt }` pair from what we
 * already know about the session (the patient's preferred language and name,
 * the clinical domain) so every transcription request is biased toward the
 * expected language and vocabulary. Used by both the phone (realtime.ts) and
 * web (web-client.ts) paths.
 */

import { isVoiceEchoTranscriptGuardEnabled } from '../../../../packages/triage/src/ed-pilot/settings';

export interface TranscriptionHintInput {
  /** Patient's preferred language ('en' | 'es'); anything else falls back to 'en'. */
  language?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Retained for caller compatibility; patient-specific medication names are intentionally not biased. */
  medications?: string[];
  /**
   * ED discharge lane (WS-G, Oct 16 2026). The ED hint keeps only the anti-fill
   * sentence and a doses-and-numbers line: no "Likely vocabulary", no symptom
   * list and no "Patient: <name>" line. The heart failure words ("weight",
   * "medications", "swollen") and the patient's name came back as fake patient
   * turns on in-ED calls. Absent or false: the heart failure hint, byte for byte.
   * The phone path passes it only while VOICE_ECHO_TRANSCRIPT_GUARD is on.
   */
  edLane?: boolean;
}

/**
 * ED lane hint lines. Both start with words the phantom filter already drops
 * ("Transcribe only clearly spoken words", "Spoken numbers are critical"), so a
 * regurgitated hint line never becomes a patient turn.
 */
const ED_HINT_EN: readonly string[] = [
  'Transcribe only clearly spoken words. Do not add, complete, or invent anything that was not clearly said, and do not fill silence with text.',
  'Spoken numbers are critical: transcribe doses, times and phone numbers with every digit (for example 1,000, not 100). Preserve the leading digit of each number.',
];

const ED_HINT_ES: readonly string[] = [
  'Transcriba solo lo que se diga claramente. No agregue, complete ni invente nada que no se haya dicho, y no rellene el silencio con texto.',
  'Los números hablados son críticos: transcriba las dosis, las horas y los números de teléfono con todos sus dígitos (por ejemplo, 1,000, no 100). Conserve el dígito inicial de cada número.',
];

export interface TranscriptionHint {
  /** ISO-639-1 code pinned on the transcription request. */
  language: 'en' | 'es';
  /** Compact context/vocabulary bias prompt. */
  prompt: string;
}

/**
 * Phone path wiring (realtime.ts): `{ edLane: true }` for an ED discharge call
 * while VOICE_ECHO_TRANSCRIPT_GUARD is on, else `{}` (the heart failure hint,
 * byte for byte). The web path does not use it.
 */
export function edLaneHintOption(
  voiceProtocol: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): { edLane?: true } {
  return voiceProtocol === 'ed_discharge' && isVoiceEchoTranscriptGuardEnabled(env)
    ? { edLane: true }
    : {};
}

/** Normalize the patient row's language value to a supported ISO code. */
export function normalizeTranscriptionLanguage(language?: string | null): 'en' | 'es' {
  return language?.trim().toLowerCase().startsWith('es') ? 'es' : 'en';
}

/**
 * Build the language pin + short vocabulary-bias prompt for a session.
 * The prompt is intentionally compact — transcription prompts work as a bias,
 * not as instructions, and long prompts degrade rather than help.
 */
export function buildTranscriptionHint(input: TranscriptionHintInput = {}): TranscriptionHint {
  const language = normalizeTranscriptionLanguage(input.language);

  if (input.edLane === true) {
    return { language, prompt: (language === 'es' ? ED_HINT_ES : ED_HINT_EN).join(' ') };
  }

  const patientName = [input.firstName, input.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(' ');
  // The prompt is a VOCABULARY bias only — deliberately NOT a first-person or
  // dialogue-style sentence. Whisper-family transcription regurgitates its prompt
  // as filler when it hallucinates on silence, so a prompt like "call between
  // Heather, a care assistant from Weill Cornell Medicine…" came back as a fake
  // "patient" turn ("Hi, my name is Heather, I'm a care assistant…"). Keep it to
  // vocabulary + the anti-fill instruction so there is nothing to echo.
  // The topic title ("Heart-failure care check-in.") went too (Oct 15, 2026):
  // it was echoed as the patient's first turn on an in-ED call and Heather
  // answered it, and it was wrong for every ED, wound, and consumer call.
  const parts: string[] =
    language === 'es'
      ? [
          'Transcriba solo lo que se diga claramente — no agregue, complete ni invente nada que no se haya dicho, y no rellene el silencio con texto.',
          'Vocabulario probable: peso en libras, medicamentos, hinchazón, falta de aire, mareo, fatiga, citas y fecha de nacimiento. No complete nombres de medicamentos usando el contexto.',
          // MED-6: "doscientos setenta y uno" (271) transcribed as 71 logged a
          // 199 lb overnight loss. Leading digits of spoken numbers are the
          // failure mode, so bias explicitly toward complete numbers.
          'Los números hablados son críticos: transcriba los pesos y las dosis con todos sus dígitos (por ejemplo, 271, no 71). Conserve el dígito inicial de cada número.',
          // Everyday symptom words the patient actually uses. Without this bias
          // they land as unrelated common words and the symptom is simply lost.
          'Palabras de síntomas comunes: hinchado, inflamado, mareado, aturdido, con flato, sin aliento, cansado, débil.',
        ]
      : [
          'Transcribe only clearly spoken words — do not add, complete, or invent anything that was not clearly said, and do not fill silence with text.',
          'Likely vocabulary: weight in pounds, medications, swelling, shortness of breath, dizziness, fatigue, appointments, date of birth. Do not complete medication names from context.',
          // MED-6: a spoken "two seventy one" (271) came back as 71 and logged a
          // 199 lb overnight loss. Dropped leading digits are the failure mode.
          'Spoken numbers are critical: transcribe weights and doses with every digit (for example 271, not 71). Preserve the leading digit of each number.',
          // Lay symptom vocabulary. "Bloated" came back as "uploaded" in a
          // clinical review — these are the words patients actually use, and
          // untethered they transcribe as unrelated common words.
          'Common symptom words: bloated, puffy, swollen, dizzy, lightheaded, winded, short of breath, worn out, weak.',
        ];

  if (patientName) {
    parts.push(language === 'es' ? `Paciente: ${patientName}.` : `Patient: ${patientName}.`);
  }
  return { language, prompt: parts.join(' ') };
}
