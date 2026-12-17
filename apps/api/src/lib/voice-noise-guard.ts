/**
 * Voice noise guard (Nov 25, 2026): Heather is too sensitive to sound.
 *
 * On realtime-auto calls the session asked OpenAI to stop Heather the instant
 * its voice detector heard anything (interrupt_response: true). A cough, a door
 * or a TV stopped her mid-sentence, then she answered the noise ("The", "0").
 * The bridge's own 700 ms barge-in debounce only decided whether to clear
 * Twilio's buffer, and a short noise's late transcript still flushed her audio
 * (supersedeAssistantOutputForCompletedTranscript).
 *
 * With the guard on for a call, the server owns interruption:
 * - interrupt_response is off; a barge-in needs VOICE_BARGE_IN_MIN_SPEECH_MS
 *   (700 ms) of continuous speech, then the bridge cancels the reply and
 *   truncates it to what was played;
 * - a shorter sound that started while Heather was talking is a "blip": its
 *   transcript never flushes her audio, and a reply OpenAI creates for it
 *   (within BLIP_REPLY_WINDOW_MS, with no other reply requested since) is
 *   cancelled before it makes a sound.
 *
 * Switch: VOICE_NOISE_GUARD (on by default; "false" turns it off everywhere)
 * for the organizations in VOICE_NOISE_GUARD_ORG_SLUGS (default
 * demo,clinical-studio). Resolved once per call; any doubt = off = today's call.
 */
import { resolveTriageOrgSlug } from './triage-decision/shadow';

type Env = Record<string, string | undefined>;

export const BLIP_REPLY_WINDOW_MS = 2000;

export function isVoiceNoiseGuardEnabled(env: Env = process.env): boolean {
  return (env.VOICE_NOISE_GUARD ?? '').trim().toLowerCase() !== 'false';
}

export function voiceNoiseGuardOrgSlugs(env: Env = process.env): ReadonlySet<string> {
  const raw = env.VOICE_NOISE_GUARD_ORG_SLUGS ?? 'demo,clinical-studio';
  return new Set(raw.split(',').map((slug) => slug.trim().toLowerCase()).filter(Boolean));
}

export async function isVoiceNoiseGuardForCall(
  input: { patientId: string | null | undefined; organizationId?: string | null },
  deps: { env?: Env; orgSlug?: typeof resolveTriageOrgSlug } = {}
): Promise<boolean> {
  const env = deps.env ?? process.env;
  if (!isVoiceNoiseGuardEnabled(env) || !input.patientId) return false;
  try {
    const slug = await (deps.orgSlug ?? resolveTriageOrgSlug)({ patientId: input.patientId, organizationId: input.organizationId });
    return Boolean(slug && voiceNoiseGuardOrgSlugs(env).has(slug.toLowerCase()));
  } catch {
    return false;
  }
}

/** A sound that started while Heather was talking and stopped before it could count as an interruption. */
export function isNoiseBlip(input: { speechMs: number | undefined; startedDuringAssistantOutput: boolean; minSpeechMs: number }): boolean {
  return input.startedDuringAssistantOutput && input.speechMs !== undefined && input.speechMs < input.minSpeechMs;
}

/** Is a reply that was just created the one OpenAI made for the last blip? */
export function isReplyToBlip(input: {
  blipAt: number | undefined;
  now: number;
  lastResponseRequestedAt: number | undefined;
}): boolean {
  if (input.blipAt === undefined) return false;
  if (input.now - input.blipAt > BLIP_REPLY_WINDOW_MS) return false;
  // A reply the bridge asked for after the blip (a tool follow-up, a nudge) is never the blip's.
  return (input.lastResponseRequestedAt ?? 0) <= input.blipAt;
}

/** How many milliseconds of Heather's current item the caller actually heard (for conversation.item.truncate). */
export function playedMsForTruncate(input: { latestMediaTimestamp: number | undefined; responseStartTimestampTwilio: number | undefined }): number | null {
  if (input.latestMediaTimestamp === undefined || input.responseStartTimestampTwilio === undefined) return null;
  const played = input.latestMediaTimestamp - input.responseStartTimestampTwilio;
  return Number.isFinite(played) && played >= 0 ? Math.round(played) : null;
}

/**
 * Layer 3 (Nov 25, 2026): noise heard as an answer. Transcripts from this week
 * held turns like "The", "There", "Um" and "0", and Heather took them as the
 * patient's answer ("0" to "is anything bothering you?" became "let's focus on
 * what's bothering you"). A fragment is a turn of one or two words that are
 * all filler, or a bare number when Heather did not ask for one. Real short
 * answers (yes, no, okay, a number she asked for) and safety words are never
 * fragments.
 */
// Not here on purpose: "mhm" and "uh huh" mean yes.
const FILLER_WORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'um', 'umm', 'uh', 'uhh', 'er', 'erm', 'ah', 'eh', 'hm', 'hmm', 'mm', 'mmm',
  'there', 'their', 'they', 'and', 'so', 'oh', 'it', 'that', 'this', 'to', 'of', 'in', 'on', 'is', 'be',
  'i', 'you', 'he', 'she', 'we', 'well', 'like', 'just', 'but', 'or', 'if', 'then',
]);

const SAFETY_WORDS = /\b(?:chest|breath|breathe|breathing|help|911|nine one one|pain|hurt|hurts|bleed|bleeding|dizzy|faint|fainted|emergency|ambulance|stroke|heart|die|dying|suicide|kill|overdose)\b/i;

const NUMBER_WORDS: ReadonlySet<string> = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'twenty', 'thirty', 'forty', 'fifty', 'hundred',
]);

/** Did Heather's last line ask for a number (a score, an amount, a time, a reading)? */
const ASKS_FOR_NUMBER =
  /\b(?:how many|how much|how often|how long|what time|what number|number|scale|out of (?:ten|10)|zero to ten|0 to 10|1 to 10|one to ten|rate|score|milligrams?|mg|pounds?|weigh|weight|temperature|reading|pressure|sugar|level|date|days?|hours?|minutes?|times? a day|tablets?|pills?|doses?)\b/i;

export function askedForNumber(assistantText: string | null | undefined): boolean {
  return Boolean(assistantText && ASKS_FOR_NUMBER.test(assistantText));
}

export function isFragmentAnswer(text: string, options: { askedForNumber?: boolean } = {}): boolean {
  const clean = text.toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return false; // empty is not ours to judge (no words = the tool's own error)
  if (SAFETY_WORDS.test(clean)) return false;
  const words = clean.split(' ');
  if (words.length > 2) return false;
  const isNumber = (w: string) => /^\d+$/.test(w) || NUMBER_WORDS.has(w);
  if (words.every((w) => FILLER_WORDS.has(w))) return true;
  if (words.every((w) => isNumber(w) || FILLER_WORDS.has(w)) && words.some(isNumber)) return !options.askedForNumber;
  return false;
}

/**
 * Dec 1, 2026 (tester feedback): "hmm" was taken as a complete answer. A turn
 * that is only a thinking sound ("hmm", "um", "let me think", "hold on") means
 * the caller is still thinking: the tool records nothing and Heather says only
 * "Take your time." and waits (THINKING_PAUSE), instead of "I didn't catch that".
 */
const THINKING_SOUNDS: ReadonlySet<string> = new Set(['hm', 'hmm', 'hmmm', 'mm', 'mmm', 'um', 'umm', 'uh', 'uhh', 'er', 'erm', 'well', 'so']);
const THINKING_PHRASE = /^(?:(?:hm+|um+|uh+|er+m?|well|so|okay|ok)[\s,.]+)*(?:let me (?:think|see)|hold on|hang on|give me a (?:second|sec|moment|minute)|one (?:second|sec|moment)|just a (?:second|sec|moment)|i'm thinking|thinking)[\s,.!?]*$/i;

export function isThinkingSound(text: string): boolean {
  const clean = text.toLowerCase().replace(/[^a-z'\s,.!?]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  if (SAFETY_WORDS.test(clean)) return false;
  if (THINKING_PHRASE.test(clean)) return true;
  const words = clean.replace(/[,.!?]/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 3 && words.every((word) => THINKING_SOUNDS.has(word));
}

/**
 * Dec 7, 2026 (Jessica's in-ED call): she cleared her throat, the transcript
 * said "coughing", and Heather answered "I'm sorry you're struggling with a
 * cough. Is it new or worse?". The transcriber writes a sound down by its name
 * ("coughing", "(clears throat)", "[sneezes]"). A turn that is ONLY such a name
 * is a sound on the line, not something the patient told her. Words around it
 * ("I'm just clearing my throat", "I have a cough", "coughing up blood") make it
 * speech, and the breathing words (gasping, wheezing, choking) are never labels:
 * those stay with the safety rules.
 */
const SOUND_LABEL =
  /^(?:(?:(?:the|a|an|some|loud|soft|light)\s+)?(?:cough(?:s|ing|ed)?|throat\s+clear(?:s|ing)?|clear(?:s|ing)?\s+(?:(?:my|his|her|their|the)\s+)?throat|ahem|sneez(?:e|es|ed|ing)|achoo|sniff(?:s|ing|les|ling)?|laugh(?:s|ing|ter)?|chuckl(?:e|es|ing)|sigh(?:s|ed|ing)?|yawn(?:s|ed|ing)?|(?:background\s+)?(?:noise|voices|chatter|talking)|static|music|tv|television|inaudible|unintelligible|indistinct|silence|crosstalk|blank\s+audio|beep(?:s|ing)?|(?:phone\s+)?ring(?:s|ing)|(?:dog\s+)?bark(?:s|ing)|door(?:\s+(?:closing|closes|slams?|opening))?|clap(?:s|ping)?|applause|footsteps|typing|rustling)(?:\s+|$))+$/;

export function isSoundLabel(text: string): boolean {
  const clean = text
    .toLowerCase()
    .replace(/[_]/g, ' ')
    .replace(/[^a-z'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;
  if (SAFETY_WORDS.test(clean)) return false;
  return clean.split(' ').length <= 4 && SOUND_LABEL.test(clean);
}

/** The tool answer when the "patient words" were only the name of a sound. */
export const SOUND_REFUSAL = {
  // A "waiting" status, not a failure; nothing was written.
  status: 'needs_clear_answer',
  speakToPatient:
    'Not recorded: what you heard was a sound on the line (a cough, a throat clear, noise), not something they told you. Do not say you are sorry about it and do not ask about it as a symptom. Ask the question you were on again, in a few words. If they then tell you about a symptom in their own words, that counts as usual.',
} as const;

export const THINKING_PAUSE = {
  // A "waiting" status, not a failure; nothing was written.
  status: 'needs_clear_answer',
  speakToPatient:
    'Not recorded: they are still thinking. Say only: "Take your time." Then wait for their answer. Do not repeat the question, answer for them, or move on.',
} as const;

/** Tools that record the patient's own words; a fragment never becomes their answer. */
export const FRAGMENT_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  'log_teach_back_result',
  'log_symptom_report',
  'assess_ed_symptom',
]);

export const FRAGMENT_REFUSAL = {
  // A "waiting" status, not a failure (call-tasks PENDING_STATUSES); nothing was written.
  status: 'needs_clear_answer',
  speakToPatient:
    'Not recorded: what you heard was a fragment or a sound, not an answer. Say: "Sorry, I didn\'t catch that." Then ask your question again, in the same words.',
} as const;

export const NOISE_FRAGMENT_PROMPT_BLOCK = `=== WHEN YOU DID NOT CATCH THE ANSWER ===
Phone lines pick up coughs, TVs and other noise. If what you heard is a single filler word or a sound ("the", "there"), a number when you did not ask for one, or anything that does not answer the question you just asked, do not take it as their answer and do not move on. Say "Sorry, I didn't catch that." and ask the same question again. If you think you heard yes or no, check it: "Sorry, did you say no?"
A cough, a throat clear, a sneeze or a laugh is a sound, not something they told you, even when it reaches you as a word ("coughing", "clears throat", "[noise]"). Do not say you are sorry about it, do not ask whether it is new or worse, and do not record it. Ask your question again. Only what they say in their own words about a cough ("I've had a cough") is a symptom.
A short real answer counts as it is: yes, no, okay, a number you asked for. "Not sure" and "I don't know" are real answers too: never say you didn't catch them; take them as they are and help from there. Any word about a warning sign (chest, breathing, pain, help, 911) always counts, even on its own.

=== WHEN THEY ARE STILL THINKING ===
"Hmm", "um", "uh", "let me think", "hold on" or "give me a second" after your question means they are still thinking, not that they answered. Say only "Take your time." (or nothing) and wait. Do not repeat the question, do not answer for them, and do not move on until they answer.

=== SOUNDING NATURAL ===
- If they ask you to repeat something ("can you repeat that?", "what was that?"), start with a short "Sure." or "Of course." and then say it again, a little slower. Say phone numbers in small groups.
- Finish the sentence you are saying before you start a new one, and say one thing at a time.
- If they stop a topic to ask something ("wait, I have a question"), answer it, then go back to what you had not finished: "Before we move on, let's finish going over your medicines." Pick up where you left off, not from the start.
- When they give a time for the next call without saying morning or evening ("ten", "around three"), ask once which they mean before you set it. Then say the day and time back once. If set_next_call_time says it had to change the time, tell them why in plain words.`;

/**
 * Layer 4 (Nov 25, 2026): one summary line per phone call, guard on or off, so
 * guarded calls can be compared with the rest (npm run report:noise-guard).
 * Counts only: no words, no ids beyond the session.
 */
export const NOISE_GUARD_SUMMARY_EVENT = 'voice.noise_guard.summary';

export interface NoiseGuardCallSummary {
  noiseGuard: boolean;
  callSeconds: number | null;
  /** Times Heather was actually cut off (any pipeline, guard or not). */
  interruptions: number;
  /** Guard only: short sounds over Heather she talked through. */
  blipsIgnored: number;
  /** Guard only: replies OpenAI made to those sounds, cancelled before a word. */
  blipRepliesCancelled: number;
  /** Guard only: late transcripts of those sounds that no longer flushed her audio. */
  transcriptFlushesSkipped: number;
  /** Guard only: interruptions the bridge made after sustained speech. */
  guardBargeIns: number;
  /** Guard only: fragments ("the", "um") not recorded as the patient's answer. */
  fragmentsRefused: number;
}

export function buildNoiseGuardCallSummary(input: {
  noiseGuard: boolean;
  startedAt: Date | null | undefined;
  endedAt: Date;
  interruptionCount: number;
  stats?: { blips: number; blipRepliesCancelled: number; bargeIns: number; transcriptFlushesSkipped: number };
  fragmentsRefused: number;
}): NoiseGuardCallSummary {
  const seconds = input.startedAt ? Math.round((input.endedAt.getTime() - input.startedAt.getTime()) / 1000) : null;
  return {
    noiseGuard: input.noiseGuard,
    callSeconds: seconds !== null && seconds >= 0 ? seconds : null,
    interruptions: input.interruptionCount,
    blipsIgnored: input.stats?.blips ?? 0,
    blipRepliesCancelled: input.stats?.blipRepliesCancelled ?? 0,
    transcriptFlushesSkipped: input.stats?.transcriptFlushesSkipped ?? 0,
    guardBargeIns: input.stats?.bargeIns ?? 0,
    fragmentsRefused: input.fragmentsRefused,
  };
}

export interface NoiseGuardGroupReport {
  calls: number;
  minutes: number;
  interruptionsPerCall: number;
  interruptionsPerTenMinutes: number | null;
  blipsIgnoredPerCall: number;
  blipRepliesCancelledPerCall: number;
  fragmentsRefusedPerCall: number;
}

const round = (n: number) => Math.round(n * 100) / 100;

function groupReport(rows: NoiseGuardCallSummary[]): NoiseGuardGroupReport {
  const calls = rows.length;
  const sum = (pick: (r: NoiseGuardCallSummary) => number) => rows.reduce((total, r) => total + pick(r), 0);
  const seconds = sum((r) => r.callSeconds ?? 0);
  const per = (n: number) => (calls ? round(n / calls) : 0);
  return {
    calls,
    minutes: round(seconds / 60),
    interruptionsPerCall: per(sum((r) => r.interruptions)),
    interruptionsPerTenMinutes: seconds > 0 ? round((sum((r) => r.interruptions) / seconds) * 600) : null,
    blipsIgnoredPerCall: per(sum((r) => r.blipsIgnored)),
    blipRepliesCancelledPerCall: per(sum((r) => r.blipRepliesCancelled)),
    fragmentsRefusedPerCall: per(sum((r) => r.fragmentsRefused)),
  };
}

/** Guarded calls beside the rest. Rows that do not look like a summary are skipped. */
export function summarizeNoiseGuardCalls(rows: readonly unknown[]): { withGuard: NoiseGuardGroupReport; withoutGuard: NoiseGuardGroupReport } {
  const valid = rows.filter(
    (r): r is NoiseGuardCallSummary =>
      !!r && typeof r === 'object' && typeof (r as NoiseGuardCallSummary).noiseGuard === 'boolean' && typeof (r as NoiseGuardCallSummary).interruptions === 'number'
  );
  return {
    withGuard: groupReport(valid.filter((r) => r.noiseGuard)),
    withoutGuard: groupReport(valid.filter((r) => !r.noiseGuard)),
  };
}

