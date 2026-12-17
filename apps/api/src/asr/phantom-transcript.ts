/**
 * Phantom-transcript guard.
 *
 * The speech-to-text layer sometimes returns text the patient never spoke:
 *  - HALLUCINATED FILLER on silence/noise, which Whisper-family models build
 *    from their own prompt — so the transcription hint ("Heather, a care
 *    assistant from Weill Cornell Medicine…") came back as a fake patient turn
 *    ("Hi, my name is Heather, I'm a care assistant at Weill Cornell Medicine").
 *  - ECHO of Heather's own TTS picked up on the line and transcribed as input.
 *
 * Feeding either to the model makes Heather respond to words the patient never
 * said — the repeated questions and derailment seen on live calls. This detects
 * both so the caller can drop them before they become a user turn.
 *
 * Kept deliberately narrow: the self-reference phrases below are things only
 * Heather (or the hint) would say, never a patient describing symptoms, so the
 * false-positive risk against real patient speech is very low.
 */

/** Phrases that only the assistant / the transcription hint would produce. */
const ASSISTANT_SELF_PATTERNS: RegExp[] = [
  /\bthis is heather\b/i,
  /\b(?:i'?m|i am|my name is)\s+heather\b/i,
  /\byour ai care companion\b/i,
  /\bcare (?:assistant|companion)\s+(?:at|from|with|here)\b/i,
  /\bweill cornell\b/i,
  /\bweekly check-?in\b/i,
  /\bdoing your (?:weekly |daily )?check-?in\b/i,
  // Spanish
  /\bsoy heather\b/i,
  /\bcompañera de cuidado\b/i,
  /\basistente de cuidado con ia\b/i,
  // 5.4 (2026-08-20): distinctive lines from the transcription hint itself —
  // transcript CA650b49 turn 17 was literally "Patient: Nadine Aug 13.", the
  // hint's trailing line arriving as a user turn.
  /\btranscribe only clearly spoken words\b/i,
  /\btranscriba solo lo que se diga claramente\b/i,
  /\blikely vocabulary\b/i,
  /\bspoken numbers are critical\b/i,
  /\bvocabulario probable\b/i,
];

/** "Patient: <name>." / "Paciente: <name>." — the hint's labeled name line. No caller speaks like this. */
const HINT_NAME_LINE = /^\s*(?:patient|paciente)\s*:\s*.+$/i;

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export type PhantomTranscriptReason =
  /** A phrase only Heather or the transcription hint would produce. */
  | 'assistant_self'
  /** The hint's "Patient: <name>." line. */
  | 'hint_name_line'
  /** A bare display-name turn (only when patientName is passed). */
  | 'patient_name'
  /** A 20+ character piece of Heather's own line. */
  | 'echo_containment'
  /** WS-G: 1 to 4 content words, every one of them in Heather's line. */
  | 'short_echo';

export interface PhantomTranscriptOptions {
  /** Heather's current or most recent spoken line, for echo detection. */
  lastAssistantText?: string | null;
  /**
   * The patient's display name: a bare-name "turn" is a hint leak. Only pass
   * this AFTER identity verification: during the gate the caller is ASKED to
   * say their name, and dropping that answer would lock them out.
   */
  patientName?: string | null;
  /**
   * WS-G echo guard (VOICE_ECHO_TRANSCRIPT_GUARD, phone path). Did this input
   * item START while Heather's audio was still audible?
   * - undefined: the old behavior. The 20-character containment rule applies
   *   whenever lastAssistantText is given (web path, live-engine ledger).
   * - true: the containment rule and the short-echo rule apply.
   * - false: neither echo rule applies. Words the patient repeats after Heather
   *   stopped are never dropped as an echo.
   */
  startedWhileAssistantAudible?: boolean;
  /**
   * Heather's line as it stood when the item started (used only when
   * startedWhileAssistantAudible is true). By the time the transcript lands, a
   * barge-in may already have replaced her current line.
   */
  assistantTextAtSpeechStart?: string | null;
}

/**
 * Answer and first-person words. A short fragment containing any of these is
 * the patient speaking ("yes", "not really", "I have", "my chest", "now",
 * "it hurts"), never an echo, even when Heather used the same word.
 */
const ANSWER_OR_FIRST_PERSON_WORDS = new Set([
  // English
  'yes', 'yeah', 'yep', 'yup', 'ya', 'yah', 'no', 'nope', 'nah', 'not', 'never', 'none', 'nothing',
  'i', "i'm", 'im', "i've", 'ive', "i'd", 'id', "i'll", 'ill', 'my', 'me', 'mine', 'myself',
  'we', "we're", 'our', 'us', 'am',
  'have', 'has', 'had', 'having', 'got', 'now', 'today', 'tonight', 'still',
  'hurts', 'hurt', 'hurting', 'feel', 'feels', 'feeling', 'felt',
  'okay', 'ok', 'sure', 'right', 'correct', 'maybe', 'think', 'know',
  "can't", 'cant', 'cannot', "don't", 'dont', "didn't", 'didnt', "won't", 'wont',
  "haven't", 'havent', "isn't", 'isnt', "wasn't", 'wasnt', "doesn't", 'doesnt',
  'help', 'wait', 'stop', 'hold', 'sorry', 'pardon', 'repeat', 'again',
  // Spanish
  'sí', 'si', 'nada', 'nunca', 'yo', 'mi', 'mis', 'tengo', 'tenía', 'tuve', 'estoy', 'estaba',
  'ahora', 'hoy', 'todavía', 'duele', 'dolió', 'siento', 'claro', 'vale', 'ayuda', 'espere',
]);

/** Function words and fillers: never counted as content, never required to match. */
const ECHO_FUNCTION_WORDS = new Set([
  // English
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'it', "it's", 'its', 'this', 'that', 'these', 'those',
  'you', 'your', 'yours', "you're", 'any', 'some', 'so', 'if', 'but', 'about', 'like', 'just',
  'do', 'does', 'did', 'what', 'how', 'when', 'where', 'which', 'who', 'there', 'then',
  'uh', 'uhh', 'um', 'umm', 'oh', 'ah', 'eh', 'er', 'hmm', 'hm', 'mm', 'mhm', 'well',
  // Spanish
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al', 'y', 'o', 'en', 'con',
  'por', 'para', 'que', 'qué', 'su', 'sus', 'usted', 'es', 'son', 'lo', 'le', 'se', 'eh',
]);

/** The short-echo rule never applies above this many content words. */
const SHORT_ECHO_MAX_CONTENT_WORDS = 4;

/**
 * Lowercased word tokens. A number written with separators becomes one digit
 * run ("9-1-1" -> "911", "1,000" -> "1000"), so "11" can be matched inside it.
 */
function echoTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\d(?:[\d,.\-]*\d)?/g, (match) => ` ${match.replace(/\D/g, '')} `)
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(/\s+/)
    .map((token) => token.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

function isDigitRun(token: string): boolean {
  return /^\d+$/.test(token);
}

/**
 * WS-G short-echo rule: 1 to 4 content words, every one of them in Heather's
 * current or last line (a digit run counts when it is a substring of one of
 * her digit runs, so "11" is inside "9-1-1"), and no answer or first-person
 * word anywhere in the fragment.
 */
function isShortEchoOfAssistant(raw: string, assistantLines: string[]): boolean {
  const tokens = echoTokens(raw);
  if (tokens.length === 0) return false;
  if (tokens.some((token) => ANSWER_OR_FIRST_PERSON_WORDS.has(token))) return false;
  const content = tokens.filter((token) => !ECHO_FUNCTION_WORDS.has(token));
  if (content.length === 0 || content.length > SHORT_ECHO_MAX_CONTENT_WORDS) return false;

  const assistantTokens = assistantLines.flatMap((line) => echoTokens(line));
  if (assistantTokens.length === 0) return false;
  const assistantWords = new Set(assistantTokens.filter((token) => !isDigitRun(token)));
  const assistantDigitRuns = assistantTokens.filter(isDigitRun);

  return content.every((token) =>
    isDigitRun(token)
      ? assistantDigitRuns.some((run) => run.includes(token))
      : assistantWords.has(token)
  );
}

/**
 * The 20-character containment rule. `strict` (the echo guard's audible mode)
 * does not drop a transcript that holds Heather's whole line PLUS words of its
 * own ("...any chest pain? Yes, a little"): the extra words are the patient's.
 */
function isContainedEcho(a: string, last: string, strict: boolean): boolean {
  if (a.length < 20 || last.length < 20) return false;
  if (a === last || last.includes(a)) return true;
  if (!a.includes(last)) return false;
  if (!strict) return true;
  const remainder = a.split(last).join(' ');
  return echoTokens(remainder).every((token) => ECHO_FUNCTION_WORDS.has(token));
}

/**
 * Why a transcript is very likely NOT the patient speaking, or null when it is
 * (or may be) the patient. See {@link PhantomTranscriptOptions} for the echo
 * guard's audible-start rules.
 */
export function classifyPhantomTranscript(
  text: string | null | undefined,
  opts?: PhantomTranscriptOptions
): PhantomTranscriptReason | null {
  const raw = (text ?? '').trim();
  if (!raw) return null; // empty is handled elsewhere; not our concern

  if (ASSISTANT_SELF_PATTERNS.some((pattern) => pattern.test(raw))) return 'assistant_self';
  if (HINT_NAME_LINE.test(raw)) return 'hint_name_line';

  const patientName = normalize(opts?.patientName ?? '');
  if (patientName && normalize(raw) === patientName) return 'patient_name';

  const audible = opts?.startedWhileAssistantAudible;
  // The patient started speaking after Heather stopped: repeating her words
  // ("swelling?", "nine one one") is the patient talking.
  if (audible === false) return null;

  const a = normalize(raw);
  if (audible === undefined) {
    // Near-verbatim echo of Heather's own most recent line. Only fires on a
    // substantial overlap so a patient echoing a short word ("okay") is safe.
    return isContainedEcho(a, normalize(opts?.lastAssistantText ?? ''), false)
      ? 'echo_containment'
      : null;
  }

  const assistantLines = [opts?.lastAssistantText, opts?.assistantTextAtSpeechStart]
    .map((line) => (line ?? '').trim())
    .filter(Boolean);
  if (assistantLines.some((line) => isContainedEcho(a, normalize(line), true))) {
    return 'echo_containment';
  }
  if (isShortEchoOfAssistant(raw, assistantLines)) return 'short_echo';
  return null;
}

/**
 * True when a transcript is very likely NOT the patient speaking: an ASR
 * hallucination that echoes the hint, or echo of Heather's own line.
 *
 * @param text the incoming transcript
 * @param opts see {@link PhantomTranscriptOptions}
 */
export function isLikelyPhantomTranscript(
  text: string | null | undefined,
  opts?: PhantomTranscriptOptions
): boolean {
  return classifyPhantomTranscript(text, opts) !== null;
}
