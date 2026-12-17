/**
 * Phone number normalization for outbound dialing.
 *
 * Twilio requires E.164 (`+<country><national>`). The dashboard lets operators
 * type numbers loosely, so a US number entered as `212-555-0199` or `2125550199`
 * would otherwise reach Twilio as `+2125550199` — read as an international
 * destination and rejected ("Account not authorized to call ..."). We default a
 * bare 10-digit (or `1`-prefixed 11-digit) number to the US/Canada `+1` region
 * and reject anything that can't be a valid E.164 number before we spend a call.
 */

export type NormalizePhoneResult =
  | { ok: true; e164: string }
  | { ok: false; reason: string };

const NANP_TEN_DIGIT_PATTERN = /^[2-9][0-9]{2}[2-9][0-9]{6}$/;
const NANP_ELEVEN_DIGIT_PATTERN = /^1[2-9][0-9]{2}[2-9][0-9]{6}$/;

/** Strip spaces, hyphens, dots, and parentheses. Keeps a leading '+'. */
export function stripPhoneFormatting(input: string): string {
  return String(input).trim().replace(/[\s\-.()]/g, '');
}

/**
 * Normalize a loosely-formatted phone number to E.164, defaulting bare
 * North American numbers to the `+1` country code.
 *
 * - `+12125550199` -> ok `+12125550199`
 * - `2125550199`   -> ok `+12125550199` (assumed US/Canada)
 * - `12125550199`  -> ok `+12125550199`
 * - `212-555-0199` -> ok `+12125550199`
 * - `+44...`       -> ok (already E.164)
 * - `+347...`      -> rejected (no '+' was supplied, then can't be valid)
 */
export function normalizePhoneNumber(input: string | null | undefined): NormalizePhoneResult {
  if (input == null || String(input).trim() === '') {
    return { ok: false, reason: 'Phone number is empty.' };
  }

  const cleaned = stripPhoneFormatting(input);

  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1);
    if (!/^[0-9]{8,15}$/.test(digits)) {
      return { ok: false, reason: 'Phone number is not a valid E.164 number.' };
    }
    return { ok: true, e164: `+${digits}` };
  }

  const digitsOnly = cleaned.replace(/\D/g, '');

  // Bare North American number: 10 digits, or 11 digits starting with country code 1.
  if (NANP_TEN_DIGIT_PATTERN.test(digitsOnly)) {
    return { ok: true, e164: `+1${digitsOnly}` };
  }
  if (NANP_ELEVEN_DIGIT_PATTERN.test(digitsOnly)) {
    return { ok: true, e164: `+${digitsOnly}` };
  }

  // Anything else without a country code prefix is ambiguous and likely a typo
  // (e.g. an international number missing its '+'). Reject rather than misdial.
  return {
    ok: false,
    reason:
      'Phone number must be a 10-digit US/Canada number or include a country code (e.g. +12125550199).',
  };
}

/**
 * Normalize patient profile phone numbers for a primarily US call workflow.
 *
 * Operators sometimes type a US area-code number with a leading '+'
 * (`+9082399303`). Plain E.164 parsing reads that as country code +90, so the
 * Twilio call is rejected as international before any TwiML is fetched. For
 * patient records, repair that exact 10-digit NANP shape to `+1...`.
 */
export function normalizePatientPhoneNumber(
  input: string | null | undefined
): NormalizePhoneResult {
  if (input == null || String(input).trim() === '') {
    return { ok: false, reason: 'Phone number is empty.' };
  }

  const cleaned = stripPhoneFormatting(input);
  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1);
    if (NANP_TEN_DIGIT_PATTERN.test(digits)) {
      return { ok: true, e164: `+1${digits}` };
    }
  }

  return normalizePhoneNumber(input);
}
