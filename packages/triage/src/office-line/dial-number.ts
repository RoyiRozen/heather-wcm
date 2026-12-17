/**
 * Split a stored office number into the number to dial and an extension. Pure.
 *
 * Before Nov 2026 office calls stripped every non-digit, so
 * "212-555-1234 ext 45" was dialed as 212555123445: a wrong number. Now the
 * extension is kept apart (Heather presses it when the phone menu invites one)
 * and a number that still doesn't look dialable is refused instead of guessed.
 */

export interface DialNumber {
  /** Digits (with a leading + when given) to hand to Twilio. Empty when there is none. */
  number: string;
  /** Extension digits, or null. */
  extension: string | null;
  /** True for a NANP 10-digit number, 11 digits starting with 1, or +E.164 (8–15 digits). */
  dialable: boolean;
}

// An extension at the end: "ext 45", "ext. 45", "extension 45", "extn 45", "x45", "#45", ",45", ";ext=45".
const EXTENSION_SUFFIX = /(?:\s*[,;]+\s*(?:ext\s*=\s*)?|\s*(?:ext(?:ension|n)?\.?|x|#)\s*[:.]?\s*)(\d{1,8})\s*$/i;

function isDialable(number: string): boolean {
  if (number.startsWith('+')) return /^\+\d{8,15}$/.test(number);
  if (/^\d{10}$/.test(number)) return true;
  return /^1\d{10}$/.test(number);
}

export function parseDialNumber(raw: string | null | undefined): DialNumber {
  const text = (raw ?? '').trim();
  if (!text) return { number: '', extension: null, dialable: false };
  let base = text;
  let extension: string | null = null;
  const match = EXTENSION_SUFFIX.exec(text);
  if (match && match.index > 0) {
    const candidateBase = text.slice(0, match.index);
    // Only treat it as an extension when what is left is itself a full number;
    // "212 555 1234" must not lose its last group to the pattern.
    const baseDigits = candidateBase.replace(/[^\d+]/g, '');
    if (isDialable(baseDigits)) {
      base = candidateBase;
      extension = match[1];
    }
  }
  const number = base.replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
  return { number, extension, dialable: isDialable(number) };
}
