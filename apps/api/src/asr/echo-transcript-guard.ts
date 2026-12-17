/**
 * WS-G echo guard for the phone path (ED pilot readiness, Oct 16 2026).
 *
 * On speakerphone the line picks up Heather's own voice, OpenAI's voice
 * detection starts an input item, and the transcriber returns her words as a
 * "patient" turn: "Hi", "Swelling?", "11" (from "9-1-1"). Those fragments
 * landed in the transcript and the teach-back window as if the patient said
 * them. This module decides, per completed input item, what to do with it.
 *
 * Scope (review R1-05): the ED discharge lane only, switch first
 * (`isEdEchoGuardActive`). Heart failure and every other lane keep the old
 * phone filter byte for byte, and their transcripts reach `reportedTranscript`
 * before the filters run, as before this build.
 *
 * Rules on the ED lane (VOICE_ECHO_TRANSCRIPT_GUARD, on unless `off`, `false`, `0`):
 * - Only an item that STARTED while Heather was audible can be an echo
 *   (`hasAudibleAssistantOutput` recorded at `speech_started`). Words the
 *   patient repeats after she stops are never treated as an echo.
 * - The echo rules are in `phantom-transcript.ts` (`classifyPhantomTranscript`).
 * - A SIGN keeps the item. An echo-shaped item that names any symptom or
 *   emergency sign (`echoTranscriptCarriesSign`: the generic floor detectors,
 *   every where-to-go table key, every ED module's red flags and expected-course
 *   words, the knowledge bank's red-flag phrases, the patient's own paper
 *   warning lines) stays in the conversation as the patient's words, so the
 *   listener, the 9-1-1 safety net, the live-evidence gates, the second reader
 *   and the post-call audit all see it as they did before this build. It is
 *   only left out of the teach-back record.
 * - An echo with no sign ("Hi", "11") is left out of the patient's words and the
 *   teach-back record. Its raw text is still evidence for the escalation tool of
 *   the reply it triggered (as before), and the realtime model heard the audio.
 *
 * Never throws: a failure inside the guard keeps the item.
 */

import { classifyPhantomTranscript, isLikelyPhantomTranscript } from './phantom-transcript';
import type { PhantomTranscriptReason } from './phantom-transcript';
import { isVoiceEchoTranscriptGuardEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { patientTurnMayReportEmergency } from '../../../../packages/triage/src/emergency-referral-detection';
import { detectAutoSafetyEscalationFromTranscript } from '../../../../packages/triage/src/escalation-detector';
import { loadWhereToGoConfig } from '../../../../packages/triage/src/where-to-go/config';
import {
  anyKeyMatches,
  foldSymptom,
  foldText,
  NEGATORS,
  paperLineMatches,
  stemWord,
} from '../../../../packages/triage/src/where-to-go/match';
import { listEdDiagnosisModules } from '../lib/ed-diagnosis-modules';
import { loadEdKnowledgeBank } from '../lib/ed-knowledge';

export { isVoiceEchoTranscriptGuardEnabled };

/**
 * Is the echo guard active for this call? Switch first (no lane work when off),
 * then the ED discharge lane only.
 */
export function isEdEchoGuardActive(
  voiceProtocol: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return isVoiceEchoTranscriptGuardEnabled(env) && voiceProtocol === 'ed_discharge';
}

/** What `speech_started` recorded for one input item. */
export interface EchoSpeechStart {
  /** `hasAudibleAssistantOutput(...)` at the moment the item started. */
  audible: boolean;
  /** Heather's current or last line at that moment (only kept when audible). */
  assistantText?: string;
}

export type PhoneTranscriptDropReason = PhantomTranscriptReason | 'legacy_phantom';

export interface PhoneTranscriptVerdict {
  drop: boolean;
  reason?: PhoneTranscriptDropReason;
  /**
   * The item looked like an echo but names a sign, so it stays the patient's
   * words for every safety path. `floor`: the generic emergency detectors;
   * `symptom`: the ED symptom vocabulary.
   */
  keptForSign?: 'floor' | 'symptom';
  /** Kept, but left out of the teach-back record (set with `keptForSign`). */
  excludeFromTeachBack?: boolean;
}

const ECHO_REASONS: ReadonlySet<PhantomTranscriptReason> = new Set(['echo_containment', 'short_echo']);

/** True for the two echo reasons (the ones a sign can overrule). */
export function isEchoDropReason(reason: PhoneTranscriptDropReason | undefined): boolean {
  return !!reason && reason !== 'legacy_phantom' && ECHO_REASONS.has(reason);
}

/**
 * Would a deterministic phone-path emergency detector act on these words as a
 * patient turn? Deliberately generous (no prior Heather line is passed, so a
 * red-flag word only counts as teaching when it is plainly hypothetical). A
 * detector error counts as a sign: keeping the item is the old behavior.
 */
export function echoTranscriptCarriesFloorSign(transcript: string): boolean {
  try {
    if (patientTurnMayReportEmergency(transcript)) return true;
    return detectAutoSafetyEscalationFromTranscript(transcript) !== null;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// The ED symptom vocabulary (union over every condition: broader than the
// patient's own module, so it can only keep more items, never fewer).
// ---------------------------------------------------------------------------

/**
 * Words in the red-flag and expected-course texts that are not symptoms
 * (folded and stemmed with the where-to-go stemmer before use). A word here can
 * still keep an item through a where-to-go key or a paper line.
 */
const NON_SYMPTOM_WORDS: readonly string[] = [
  // English function words
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as', 'into', 'onto',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'there', 'their',
  'they', 'them', 'you', 'your', 'yours', 'we', 'our', 'us', 'i', 'my', 'me', 'he', 'she', 'his', 'her', 'who', 'whom',
  'what', 'which', 'when', 'where', 'while', 'how', 'why', 'if', 'then', 'than', 'so', 'but', 'also', 'just', 'only',
  'any', 'some', 'all', 'each', 'every', 'other', 'another', 'such', 'same', 'own', 'about', 'like', 'up', 'out',
  'over', 'under', 'off', 'after', 'before', 'during', 'until', 'since', 'again', 'once', 'still', 'even', 'ever',
  'do', 'does', 'did', 'done', 'have', 'has', 'had', 'having', 'get', 'gets', 'getting', 'got', 'go', 'goes', 'going',
  'went', 'come', 'comes', 'coming', 'came', 'make', 'makes', 'made', 'take', 'takes', 'taking', 'took', 'taken',
  'can', 'could', 'may', 'might', 'must', 'should', 'would', 'will', 'shall', 'let', 'lets', 'keep', 'keeps',
  'very', 'more', 'most', 'less', 'least', 'much', 'many', 'few', 'lot', 'too', 'enough', 'well', 'often', 'usually',
  'new', 'first', 'last', 'next', 'one', 'two', 'three', 'both', 'either', 'neither', 'way', 'thing', 'things',
  // Care and logistics words
  'call', 'calls', 'calling', 'return', 'back', 'doctor', 'doctors', 'office', 'clinic', 'nurse', 'provider',
  'emergency', 'department', 'room', 'er', 'ed', 'hospital', 'care', 'team', 'seek', 'see', 'seen', 'visit',
  'appointment', 'follow', 'followup', 'immediately', 'right', 'away', 'now', 'today', 'tonight', 'tomorrow',
  'day', 'days', 'hour', 'hours', 'week', 'weeks', 'minute', 'minutes', 'time', 'times', 'within', 'least',
  'medicine', 'medicines', 'medication', 'medications', 'prescribed', 'prescription', 'dose', 'doses', 'pill', 'pills',
  'antibiotic', 'antibiotics', 'treatment', 'treated', 'test', 'tests', 'result', 'results', 'discharge',
  'expected', 'normal', 'usual', 'typical', 'common', 'okay', 'ok', 'fine', 'sure', 'yes', 'no', 'not',
  'patient', 'person', 'someone', 'anyone', 'people', 'help', 'need', 'needs', 'sign', 'signs', 'symptom',
  'symptoms', 'evaluated', 'episode', 'feel', 'feels', 'feeling', 'felt', 'start', 'started', 'begin', 'begins',
  'paper', 'papers', 'paperwork', 'question', 'questions', 'calendar', 'phone', 'number', 'say', 'says', 'said',
  'tell', 'told', 'know', 'think', 'want', 'good', 'great', 'thanks', 'thank', 'please', 'sound', 'sounds',
  // Spanish function and logistics words
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'o', 'u', 'de', 'del', 'al', 'en', 'con', 'sin', 'por',
  'para', 'que', 'qué', 'su', 'sus', 'usted', 'ustedes', 'es', 'son', 'está', 'están', 'esta', 'este', 'esto', 'lo',
  'le', 'les', 'se', 'si', 'sí', 'mi', 'mis', 'muy', 'más', 'menos', 'como', 'cuando', 'donde', 'hay', 'ha', 'han',
  'puede', 'pueden', 'debe', 'llame', 'llamar', 'vuelva', 'volver', 'regrese', 'médico', 'doctor', 'clínica',
  'emergencias', 'hospital', 'hoy', 'ahora', 'días', 'día', 'horas', 'hora', 'medicamento', 'medicamentos',
];

let nonSymptomStems: ReadonlySet<string> | undefined;
function nonSymptomWords(): ReadonlySet<string> {
  if (!nonSymptomStems) {
    const out = new Set<string>();
    for (const word of NON_SYMPTOM_WORDS) {
      for (const token of foldText(word).match(/[a-z0-9]+/g) ?? []) out.add(stemWord(token));
    }
    nonSymptomStems = out;
  }
  return nonSymptomStems;
}

interface SymptomVocabulary {
  /** Every where-to-go ER and ED follow-up office key, every row. */
  whereToGoKeys: string[];
  /** Stemmed symptom words from module red flags and expected course, KB red-flag phrases, table sign texts. */
  words: ReadonlySet<string>;
}

let cachedVocabulary: SymptomVocabulary | undefined;

function addWords(target: Set<string>, text: string | null | undefined): void {
  if (!text) return;
  const stop = nonSymptomWords();
  for (const token of foldText(text).match(/[a-z0-9]+/g) ?? []) {
    if (/^\d+$/.test(token) || token.length < 3) continue;
    const stem = stemWord(token);
    if (stop.has(stem) || NEGATORS.has(stem)) continue;
    target.add(stem);
  }
}

/** Built once per process from committed clinical data; any source that fails to load is skipped. */
function symptomVocabulary(): SymptomVocabulary {
  if (cachedVocabulary) return cachedVocabulary;
  const words = new Set<string>();
  const whereToGoKeys: string[] = [];

  try {
    for (const module of listEdDiagnosisModules()) {
      for (const flag of [...module.redFlags.emergent, ...module.redFlags.urgent]) {
        addWords(words, flag.en);
        addWords(words, flag.es);
      }
      for (const line of [...module.expectedCourse.en, ...module.expectedCourse.es]) addWords(words, line);
    }
  } catch {
    // keep what loaded
  }

  try {
    const bank = loadEdKnowledgeBank();
    for (const condition of bank?.conditions ?? []) {
      for (const flag of condition.redFlags ?? []) {
        addWords(words, flag.concept);
        for (const phrase of [...(flag.patientPhrases ?? []), ...(flag.redPhrases ?? [])]) addWords(words, phrase);
      }
      for (const trigger of condition.emergencyTriggers ?? []) addWords(words, trigger.text);
      for (const sign of condition.concerningSigns ?? []) addWords(words, sign.text);
    }
    for (const flag of bank?.global?.crossCuttingRedFlags ?? []) {
      addWords(words, flag.concept);
      for (const phrase of [...(flag.patientPhrases ?? []), ...(flag.redPhrases ?? [])]) addWords(words, phrase);
    }
  } catch {
    // keep what loaded
  }

  try {
    const table = loadWhereToGoConfig();
    for (const row of table?.rows ?? []) {
      // The ER and ED follow-up office columns (the regular doctor and expected
      // columns are logistics and normal course; the module texts cover course).
      const entries = [...row.er.keySigns, ...row.er.otherSigns, ...row.edFollowUpOffice];
      for (const entry of entries) {
        whereToGoKeys.push(...entry.keys);
        addWords(words, entry.text?.en);
        addWords(words, entry.text?.es);
      }
    }
  } catch {
    // keep what loaded
  }

  cachedVocabulary = { whereToGoKeys, words };
  return cachedVocabulary;
}

/** Test seam: rebuild the vocabulary on the next call. */
export function resetEchoSymptomVocabularyCache(): void {
  cachedVocabulary = undefined;
}

/**
 * Does this fragment name a symptom from the ED content? Any affirmed word in
 * the symptom vocabulary, any where-to-go key, or (with the patient's own
 * "return to the ED if" lines) a paper line match. An error counts as a sign.
 */
export function echoTranscriptCarriesSymptomSign(
  transcript: string,
  paperWarnings: readonly string[] = []
): boolean {
  try {
    const vocabulary = symptomVocabulary();
    const symptom = foldSymptom(transcript);
    if ([...symptom.affirmed].some((word) => vocabulary.words.has(word))) return true;
    if (anyKeyMatches(vocabulary.whereToGoKeys, symptom)) return true;
    return paperWarnings.some((line) => paperLineMatches(line, symptom));
  } catch {
    return true;
  }
}

/** Floor detectors first, then the symptom vocabulary. */
export function echoTranscriptCarriesSign(
  transcript: string,
  paperWarnings: readonly string[] = []
): 'floor' | 'symptom' | null {
  if (echoTranscriptCarriesFloorSign(transcript)) return 'floor';
  if (echoTranscriptCarriesSymptomSign(transcript, paperWarnings)) return 'symptom';
  return null;
}

/** The patient's own "return to the ED if" lines from the router (never throws). */
export function readPaperWarnings(router: unknown): string[] {
  try {
    const read = (router as { getEdWhereToGo?: () => unknown } | undefined)?.getEdWhereToGo;
    if (typeof read !== 'function') return [];
    const inputs = read.call(router) as { paperWarnings?: unknown } | undefined;
    return Array.isArray(inputs?.paperWarnings)
      ? inputs.paperWarnings.filter((line): line is string => typeof line === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Heather's current or last line from the router, or '' (never throws). */
export function readAssistantLine(router: unknown): string {
  try {
    const read = (router as { getLastAssistantTurnText?: () => unknown } | undefined)?.getLastAssistantTurnText;
    if (typeof read !== 'function') return '';
    const text = read.call(router);
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/**
 * The phantom check for one completed phone input item.
 *
 * @param transcript the trimmed transcript
 * @param input.guardEnabled `isEdEchoGuardActive(...)` for this call (read by the caller once per item)
 * @param input.lastAssistantText Heather's current or last line now
 * @param input.speechStart what `speech_started` recorded for this item, if anything
 * @param input.paperWarnings the patient's own "return to the ED if" lines
 */
export function decidePhoneTranscriptPhantom(
  transcript: string,
  input: {
    guardEnabled: boolean;
    lastAssistantText?: string | null;
    speechStart?: EchoSpeechStart;
    paperWarnings?: readonly string[];
  }
): PhoneTranscriptVerdict {
  if (!input.guardEnabled) {
    return isLikelyPhantomTranscript(transcript) ? { drop: true, reason: 'legacy_phantom' } : { drop: false };
  }

  let reason: PhantomTranscriptReason | null;
  try {
    reason = classifyPhantomTranscript(transcript, {
      lastAssistantText: input.lastAssistantText,
      assistantTextAtSpeechStart: input.speechStart?.assistantText,
      startedWhileAssistantAudible: input.speechStart?.audible === true,
    });
  } catch {
    // Never lose a patient turn to a guard bug; the old filter still runs.
    return isLikelyPhantomTranscript(transcript) ? { drop: true, reason: 'legacy_phantom' } : { drop: false };
  }

  if (!reason) return { drop: false };
  if (ECHO_REASONS.has(reason)) {
    const sign = echoTranscriptCarriesSign(transcript, input.paperWarnings ?? []);
    if (sign) return { drop: false, reason, keptForSign: sign, excludeFromTeachBack: true };
  }
  return { drop: true, reason };
}

/** Counts only, for logs (never the words). */
export function echoTranscriptShape(transcript: string): { length: number; words: number } {
  const trimmed = transcript.trim();
  return { length: trimmed.length, words: trimmed ? trimmed.split(/\s+/).length : 0 };
}
