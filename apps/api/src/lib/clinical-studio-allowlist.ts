/**
 * Clinical Studio solo-mode phone allowlist (CTP #3 Block 1.1, 2026-08-23).
 *
 * While Royi travels (Aug 25 - Sep 7) Dr. Jawad runs the studio with no
 * engineer present. FEATURE_CLINICAL_STUDIO_SOLO=true makes the studio's dial
 * action refuse any number not listed in STUDIO_ALLOWED_PHONES (comma-separated
 * E.164), so an unattended session can never ring anyone but the reviewers
 * themselves. The outreach hold is unrelated: studio calls are manual, not
 * protocol outreach, and stay manual either way.
 *
 * OFF (default) = behavior exactly as before: any saved reviewer phone dials.
 */
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { isFeatureEnabled } from './feature-flags';

/** Parse STUDIO_ALLOWED_PHONES into normalized E.164 numbers (invalid entries dropped). */
export function parseStudioAllowedPhones(
  raw: string | undefined = process.env.STUDIO_ALLOWED_PHONES
): string[] {
  if (!raw) return [];
  const numbers: string[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized = normalizePatientPhoneNumber(trimmed);
    if (normalized.ok) numbers.push(normalized.e164);
  }
  return [...new Set(numbers)];
}

/**
 * Why this dial must be refused, or null when it may proceed.
 * Pure on its inputs so both paths unit-test without env juggling.
 */
export function studioDialRefusalReason(
  phone: string,
  options: {
    soloMode?: boolean;
    allowedPhones?: string[];
  } = {}
): string | null {
  const solo = options.soloMode ?? isFeatureEnabled('FEATURE_CLINICAL_STUDIO_SOLO');
  if (!solo) return null;
  const allowed = options.allowedPhones ?? parseStudioAllowedPhones();
  if (allowed.length === 0) {
    return 'Solo mode is on but no studio phone numbers are allowed (STUDIO_ALLOWED_PHONES is empty). Text Royi to add your number.';
  }
  const normalized = normalizePatientPhoneNumber(phone);
  const e164 = normalized.ok ? normalized.e164 : phone;
  if (allowed.includes(e164)) return null;
  return `This number is not on the studio allowlist for unattended sessions. Calls can only go to a listed reviewer phone — text Royi to add ${e164}.`;
}
