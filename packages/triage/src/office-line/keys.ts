/**
 * Server checks on every key press Heather asks for. Pure.
 *
 * Only 0-9, *, # and the 'w' half-second pause. A menu choice is short; a longer
 * sequence must be the extension on file. The keys pressed so far on the call,
 * joined, may never spell out a patient identifier (date of birth, phone,
 * record or member number), so a date of birth can't leak one digit at a time.
 */

export type KeyCheck =
  | { ok: true; keys: string }
  | { ok: false; reason: 'bad_characters' | 'too_long' | 'identifier' | 'too_many_presses' };

export interface KeyCheckInput {
  keys: string;
  /** Every key pressed on this call so far, in order. */
  pressedSoFar: string;
  presses: number;
  maxPresses: number;
  extensionOnFile?: string | null;
  /** Digit strings never to key, from patientIdentifierDigits(). */
  identifiers: readonly string[];
}

const MENU_CHOICE_MAX = 3;

export function checkKeyPress(input: KeyCheckInput): KeyCheck {
  const keys = input.keys.trim();
  if (!/^[0-9*#w]{1,10}$/.test(keys)) return { ok: false, reason: 'bad_characters' };
  if (input.presses >= input.maxPresses) return { ok: false, reason: 'too_many_presses' };
  const digits = keys.replace(/[^0-9]/g, '');
  const isExtension = Boolean(input.extensionOnFile) && digits === input.extensionOnFile;
  if (!isExtension && keys.replace(/w/g, '').length > MENU_CHOICE_MAX) return { ok: false, reason: 'too_long' };
  const cumulative = `${input.pressedSoFar}${keys}`.replace(/[^0-9]/g, '');
  if (input.identifiers.some((id) => id.length >= 6 && cumulative.includes(id))) return { ok: false, reason: 'identifier' };
  return { ok: true, keys };
}

/** The forms a patient identifier could be keyed in. Short values (< 6 digits) are skipped: too common to block. */
export function patientIdentifierDigits(input: {
  dateOfBirth?: string | Date | null;
  phone?: string | null;
  mrn?: string | null;
  memberId?: string | null;
}): string[] {
  const out = new Set<string>();
  const dob = input.dateOfBirth instanceof Date ? input.dateOfBirth.toISOString().slice(0, 10) : input.dateOfBirth ?? '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dob);
  if (m) {
    const [, yyyy, mm, dd] = m;
    const yy = yyyy.slice(2);
    const mNoPad = String(Number(mm));
    const dNoPad = String(Number(dd));
    for (const form of [`${mm}${dd}${yyyy}`, `${mm}${dd}${yy}`, `${yyyy}${mm}${dd}`, `${mNoPad}${dNoPad}${yyyy}`, `${dd}${mm}${yyyy}`]) {
      out.add(form);
    }
  }
  const phone = (input.phone ?? '').replace(/\D/g, '');
  const local = phone.length === 11 && phone.startsWith('1') ? phone.slice(1) : phone;
  if (local.length >= 7) {
    out.add(local);
    out.add(local.slice(-7));
  }
  for (const value of [input.mrn, input.memberId]) {
    const digits = (value ?? '').replace(/\D/g, '');
    if (digits.length >= 6) out.add(digits);
  }
  return [...out].filter((d) => d.length >= 6);
}
