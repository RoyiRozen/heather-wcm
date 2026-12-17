/**
 * Voicemail on office calls. Pure.
 *
 * Policy: leave a message only on the LAST attempt (earlier attempts hang up
 * and try again), at most one per task per office per 24 hours, and never
 * without a callback number. The message is fixed text played by Twilio after
 * the beep: no patient name, no health details, nothing a wrong mailbox could
 * misuse.
 */

export interface VoicemailPolicyInput {
  attempt: number;
  maxAttempts: number;
  /** A message was already left for this task at this office in the last 24 hours. */
  leftRecently: boolean;
  callbackNumber: string | null | undefined;
}

export type VoicemailDecision = { leave: true } | { leave: false; reason: 'not_last_attempt' | 'left_recently' | 'no_callback_number' };

export function decideVoicemail(input: VoicemailPolicyInput): VoicemailDecision {
  if (!input.callbackNumber || input.callbackNumber.replace(/\D/g, '').length < 10) return { leave: false, reason: 'no_callback_number' };
  if (input.leftRecently) return { leave: false, reason: 'left_recently' };
  if (input.attempt < input.maxAttempts) return { leave: false, reason: 'not_last_attempt' };
  return { leave: true };
}

/** "2125550100" → "2 1 2, 5 5 5, 0 1 0 0" so a phone voice reads it digit by digit. */
export function spokenPhoneNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (local.length !== 10) return local.split('').join(' ');
  return [local.slice(0, 3), local.slice(3, 6), local.slice(6)].map((group) => group.split('').join(' ')).join(', ');
}

export function officeVoicemailMessage(input: { orgName?: string | null; callbackNumber: string; reference?: string | null }): string {
  const who = input.orgName?.trim() ? `the care team at ${input.orgName.trim()}` : "a patient's care team";
  const number = spokenPhoneNumber(input.callbackNumber);
  const reference = input.reference?.trim() ? ` When you call, please mention reference ${input.reference.trim().split('').join(' ')}.` : '';
  return `Hi, this is Heather, an automated assistant calling for ${who}, to help schedule an appointment for one of your patients. Please call us back at ${number}. Again, that's ${number}.${reference} Thank you.`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** TwiML that speaks the message (Polly neural, a little slower, like patient voicemails) and hangs up. */
export function officeVoicemailTwiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Say voice="Polly.Joanna-Neural"><prosody rate="95%">${escapeXml(message)}</prosody></Say><Hangup/></Response>`;
}
