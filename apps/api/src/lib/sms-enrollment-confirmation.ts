/**
 * Is a bare "YES" text an answer to the enrollment double opt-in?
 *
 * The SMS webhook used to treat EVERY "YES" / "Y" / "CONFIRM" as the opt-in
 * reply and answer with the fixed "You're now enrolled in MedComm Consult heart
 * failure monitoring" text, before Heather ever saw it. On Oct 15, 2026 an ED
 * patient texted "I'm also having some pains", Heather asked "Where is the
 * pain, and is it worsening?", the patient answered "Yes", and got the HF
 * enrollment text, twice. The pain was never followed up.
 *
 * It is an opt-in reply only when the last thing we texted this patient was
 * the opt-in request (dashboard POST /enroll). Anything else is conversation
 * and goes to Heather.
 */

const ENROLLMENT_REQUEST_PATTERN = /reply YES to confirm enrollment/i;

export interface SmsMessageLike {
  direction: string;
  content: string;
}

/** `recentMessages` newest first, as `messageRepository.findByPatientId` returns them. */
export function isAwaitingEnrollmentConfirmation(recentMessages: SmsMessageLike[]): boolean {
  const lastOutbound = recentMessages.find((message) => message.direction === 'outbound');
  return Boolean(lastOutbound && ENROLLMENT_REQUEST_PATTERN.test(lastOutbound.content));
}
