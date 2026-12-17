/**
 * Patient phone entry (Nov 6, 2026): any common US format is accepted and no
 * "+" is needed. Mirrors the server's normalizePatientPhoneNumber
 * (packages/common/src/phone.ts), so what passes here is what the server stores.
 */

export const US_PHONE_PLACEHOLDER = '(212) 555-0100';

export const US_PHONE_HINT = 'Any US format works, like (212) 555-0100, 212-555-0100 or 2125550100. No +1 needed.';

export const US_PHONE_INVALID = 'Enter a 10-digit US phone number, like (212) 555-0100.';

const NANP_TEN_DIGITS = /^[2-9][0-9]{2}[2-9][0-9]{6}$/;
const NANP_ELEVEN_DIGITS = /^1[2-9][0-9]{2}[2-9][0-9]{6}$/;

export type UsPhoneCheck = { ok: true; e164: string } | { ok: false; message: string };

/** Checks a typed phone number; `e164` is what the server will store. */
export function checkUsPhone(raw: string): UsPhoneCheck {
  const cleaned = String(raw ?? '').trim().replace(/[\s\-.()]/g, '');
  if (!cleaned) return { ok: false, message: US_PHONE_INVALID };
  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1);
    // A full international number is still accepted, as the server does.
    if (/^[0-9]{8,15}$/.test(digits)) return { ok: true, e164: `+${digits}` };
    return { ok: false, message: US_PHONE_INVALID };
  }
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length !== cleaned.length) return { ok: false, message: US_PHONE_INVALID };
  if (NANP_TEN_DIGITS.test(digits)) return { ok: true, e164: `+1${digits}` };
  if (NANP_ELEVEN_DIGITS.test(digits)) return { ok: true, e164: `+${digits}` };
  return { ok: false, message: US_PHONE_INVALID };
}
