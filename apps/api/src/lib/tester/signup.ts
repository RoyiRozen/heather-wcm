/**
 * Tester workflow: the sign-up form, checked. Pure (the invite codes come from
 * the environment passed in).
 */
import { normalizePatientPhoneNumber } from '../../../../../packages/common/src/phone';
import { TESTER_ROLES, type TesterRole } from '../../../../../packages/storage/src/schema';
import { DEFAULT_TESTER_CASE_KEY, parseTesterCaseKey, type TesterCaseKey } from './catalog';
import { isValidTesterInviteCode } from './settings';

const NAME_MAX = 80;
/** Letters (any script), spaces, apostrophes, periods and hyphens: the QR sign-up rule. */
const NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u;

export interface TesterSignupInput {
  firstName: string;
  lastName: string | null;
  phone: string;
  role: TesterRole;
  code: string;
  /** The case the tester picked (Dec 2, 2026); missing = the default case, an unknown key is refused. */
  caseKey: TesterCaseKey;
}

export type TesterSignupParse =
  | { ok: true; value: TesterSignupInput }
  | { ok: false; field: 'firstName' | 'lastName' | 'phone' | 'role' | 'consent' | 'code' | 'caseKey'; error: string };

function cleanName(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

export function parseTesterSignup(body: unknown, env: NodeJS.ProcessEnv = process.env): TesterSignupParse {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (!isValidTesterInviteCode(b.code, env)) {
    return { ok: false, field: 'code', error: 'This link needs a valid invite code.' };
  }
  const firstName = cleanName(b.firstName);
  if (!firstName || firstName.length > NAME_MAX || !NAME_PATTERN.test(firstName)) {
    return { ok: false, field: 'firstName', error: 'Please enter your first name.' };
  }
  const lastName = cleanName(b.lastName);
  if (lastName && (lastName.length > NAME_MAX || !NAME_PATTERN.test(lastName))) {
    return { ok: false, field: 'lastName', error: 'Please check your last name.' };
  }
  const phone = normalizePatientPhoneNumber(typeof b.phone === 'string' ? b.phone : '');
  if (!phone.ok) {
    return { ok: false, field: 'phone', error: 'Please enter a valid US mobile number.' };
  }
  const role = typeof b.role === 'string' && (TESTER_ROLES as readonly string[]).includes(b.role) ? (b.role as TesterRole) : null;
  if (!role) {
    return { ok: false, field: 'role', error: 'Please pick the option that fits you best.' };
  }
  const caseKey = b.caseKey === undefined || b.caseKey === null || b.caseKey === '' ? DEFAULT_TESTER_CASE_KEY : parseTesterCaseKey(b.caseKey);
  if (!caseKey) {
    return { ok: false, field: 'caseKey', error: 'Please pick a case.' };
  }
  if (b.consent !== true) {
    return { ok: false, field: 'consent', error: 'Please agree so Heather can call you.' };
  }
  return { ok: true, value: { firstName, lastName: lastName || null, phone: phone.e164, role, code: String(b.code).trim().toLowerCase(), caseKey } };
}

/** A US number a tester typed, as E.164, or null when it cannot be dialed. */
export function parseTesterPhone(value: unknown): string | null {
  const phone = normalizePatientPhoneNumber(typeof value === 'string' ? value : '');
  return phone.ok ? phone.e164 : null;
}
