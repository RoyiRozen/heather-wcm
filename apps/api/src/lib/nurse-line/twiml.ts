/**
 * Nurse line (FEATURE_NURSE_LIVE_CALLS): the fixed words and the TwiML, pure.
 *
 * The patient who answers hears ONE short intro, then hold music inside a Twilio
 * conference that does not start until a nurse joins. Every nurse number rings
 * at once; each nurse hears a short screen ("press 1"), so a nurse's voicemail
 * can never take the patient. The first nurse to press 1 joins the conference.
 * No nurse in time: the patient's leg is redirected to Heather (runner.ts).
 *
 * Copy is fixed (no model); no em dashes. Logs and copy never carry a full name.
 */

export const NURSE_LINE_VOICE = 'Polly.Joanna-Neural';

/** What the patient hears the moment they pick up. PHI-free: no name, no reason. */
export const NURSE_LINE_INTRO =
  "Hi, this is Heather, an AI care companion calling for your care team. I'm connecting you with your nurse now. It'll just be a moment.";

/** Heather's first words when no nurse joined in time (realtime bootstrap). */
export const NURSE_LINE_FALLBACK_OPENING =
  "Thanks for holding. Your nurse is tied up right now, so I'll do this check-in with you.";

export const NURSE_SCREEN_PRESS_ONE = 'Press 1 to take the call.';
export const NURSE_SCREEN_NO_INPUT = 'No problem. Goodbye.';
export const NURSE_CONNECTING = 'Connecting you now.';
export const NURSE_ALREADY_TAKEN = 'Another nurse already has this call. Thank you.';
export const NURSE_PATIENT_GONE = 'This patient is no longer on hold. Thank you.';

/** Gentle classical track Twilio hosts for hold music; override with NURSE_LINE_HOLD_MUSIC_URL. */
export const DEFAULT_HOLD_MUSIC_URL = 'http://com.twilio.music.classical.s3.amazonaws.com/ith_brahms-116-4.mp3';

export const DEFAULT_HOLD_SECONDS = 30;
const MIN_HOLD_SECONDS = 15;
const MAX_HOLD_SECONDS = 120;

/** How long the patient waits for a nurse before Heather takes the call. */
export function nurseLineHoldSeconds(raw: string | undefined = process.env.NURSE_LINE_HOLD_SECONDS): number {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(n)) return DEFAULT_HOLD_SECONDS;
  return Math.min(MAX_HOLD_SECONDS, Math.max(MIN_HOLD_SECONDS, n));
}

/** Nurse phones stop ringing a little before the hold runs out. */
export function nurseRingSeconds(holdSeconds: number): number {
  return Math.max(10, holdSeconds - 5);
}

export function holdMusicUrl(raw: string | undefined = process.env.NURSE_LINE_HOLD_MUSIC_URL): string {
  const value = String(raw ?? '').trim();
  return /^https?:\/\//.test(value) ? value : DEFAULT_HOLD_MUSIC_URL;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Conference room for one patient call; Twilio CallSids are [A-Za-z0-9]. */
export function conferenceNameFor(patientCallSid: string): string {
  return `nurse-line-${patientCallSid.replace(/[^A-Za-z0-9]/g, '')}`;
}

/**
 * "MedComm patient call for Maria R." What the nurse hears before pressing 1.
 * First name and last initial only; letters, spaces, hyphens and apostrophes.
 */
export function nurseScreenLabel(firstName?: string | null, lastName?: string | null): string {
  const clean = (v?: string | null) => String(v ?? '').replace(/[^\p{L}\s'-]/gu, '').trim();
  const first = clean(firstName).split(/\s+/)[0] ?? '';
  const initial = clean(lastName).charAt(0);
  if (!first) return 'MedComm patient call.';
  return `MedComm patient call for ${first}${initial ? ` ${initial.toUpperCase()}.` : '.'}`;
}

/** Last four digits of a phone number, or null. */
export function phoneLast4(phone?: string | null): string | null {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

const say = (text: string) => `<Say voice="${NURSE_LINE_VOICE}">${escapeXml(text)}</Say>`;

function wrap(body: string[]): string {
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>', ...body.map((l) => `  ${l}`), '</Response>'].join('\n');
}

/**
 * The patient's leg: intro, then wait in the conference (music) until a nurse
 * joins. No `action` on purpose: when the nurse hangs up the conference ends and
 * the call ends with it, and a REST redirect to Heather (no nurse in time) can
 * never race an action callback.
 */
export function buildPatientHoldTwiml(input: {
  conferenceName: string;
  waitUrl: string;
  /** Recording disclosure (listed orgs only): one sentence after the intro. Absent = today's TwiML. */
  recordingLine?: string | null;
}): string {
  return wrap([
    say(input.recordingLine ? `${NURSE_LINE_INTRO} ${input.recordingLine}` : NURSE_LINE_INTRO),
    '<Dial>',
    `  <Conference waitUrl="${escapeXml(input.waitUrl)}" waitMethod="POST" startConferenceOnEnter="false" endConferenceOnExit="true" beep="false">${escapeXml(input.conferenceName)}</Conference>`,
    '</Dial>',
  ]);
}

/** Conference waitUrl: hold music (played once; the server timer ends the wait). */
export function buildHoldWaitTwiml(musicUrl: string = holdMusicUrl()): string {
  return wrap([`<Play>${escapeXml(musicUrl)}</Play>`]);
}

/** Optional words, then hang up. */
export function buildHangupTwiml(text?: string): string {
  return wrap([...(text ? [say(text)] : []), '<Hangup/>']);
}

/** The nurse's leg when they answer: who it is, press 1. No key = hang up. */
export function buildNurseScreenTwiml(input: { label: string; acceptUrl: string }): string {
  return wrap([
    `<Gather numDigits="1" timeout="8" action="${escapeXml(input.acceptUrl)}" method="POST">`,
    `  ${say(`${input.label} ${NURSE_SCREEN_PRESS_ONE}`)}`,
    '  <Pause length="1"/>',
    `  ${say(NURSE_SCREEN_PRESS_ONE)}`,
    '</Gather>',
    say(NURSE_SCREEN_NO_INPUT),
    '<Hangup/>',
  ]);
}

/** The nurse pressed 1 and won: join the patient's conference. */
export function buildNurseJoinTwiml(conferenceName: string): string {
  return wrap([
    say(NURSE_CONNECTING),
    '<Dial>',
    `  <Conference startConferenceOnEnter="true" endConferenceOnExit="true" beep="false">${escapeXml(conferenceName)}</Conference>`,
    '</Dial>',
  ]);
}

/** Send the patient's leg back to the normal Heather TwiML (REST update). */
export function buildRedirectTwiml(url: string): string {
  return wrap([`<Redirect method="POST">${escapeXml(url)}</Redirect>`]);
}

/** Append nurseLine=fallback to the outbound-twiml path the call started on. */
export function fallbackPathFor(originalUrl: string): string {
  const [path, query = ''] = originalUrl.split('?');
  const params = new URLSearchParams(query);
  params.delete('nurseLine');
  params.set('nurseLine', 'fallback');
  return `${path}?${params.toString()}`;
}

/** Calls that never use the nurse line: the in-ED teach-back and wound care. */
const EXCLUDED_CALL_VARIANTS = new Set(['teach_back', 'wound_care']);

export function callVariantAllowsNurseLine(callVariant?: string | null): boolean {
  const v = String(callVariant ?? '').trim();
  if (!v) return true;
  if (EXCLUDED_CALL_VARIANTS.has(v)) return false;
  return !v.startsWith('tb:');
}

/** Twilio CallStatus values after which a nurse leg can no longer take the call. */
export function isTerminalCallStatus(status?: string | null): boolean {
  return ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(String(status ?? ''));
}
