/**
 * What a patient gets when Heather could not produce a reply to their text.
 *
 * Before 2026-10-14 an error anywhere in the inbound-SMS handler (the model
 * call, a tool, the database) ended in a bare 500 and the patient got nothing:
 * that is how every text reply went unanswered while the model call 400'd.
 * Silence is the worst answer to a patient who may be getting worse, so the
 * webhook sends this fixed text instead whenever it reaches the patient but
 * fails before Heather's own reply goes out.
 *
 * Fixed wording on purpose (no model involved, nothing to go wrong): it says
 * the reply failed, asks for a retry, and gives the emergency instruction. It
 * makes no promise that anyone will call back, because nothing here pages.
 */

export const SMS_REPLY_UNAVAILABLE_EN =
  "Sorry, I couldn't reply to your message just now. Please text me again in a few minutes. If you think this is an emergency, call 911.";

export const SMS_REPLY_UNAVAILABLE_ES =
  'Lo siento, no pude responder a tu mensaje en este momento. Por favor, escríbeme de nuevo en unos minutos. Si crees que es una emergencia, llama al 911.';

export function smsReplyUnavailableText(language: string | null | undefined): string {
  return language?.trim().toLowerCase().startsWith('es') ? SMS_REPLY_UNAVAILABLE_ES : SMS_REPLY_UNAVAILABLE_EN;
}
