/**
 * Password policy for clinician accounts (CTP #3 Block 1.5, 2026-08-23).
 *
 * Seen on screen during the Aug 21 CTP session: demo accounts whose username
 * and password are the same word, on a system that is weeks away from holding
 * real patient data. Separately, a login failed because the password field had
 * a trailing space — so the fix has two halves: a real policy on new
 * credentials, and an honest error when whitespace is the actual problem.
 *
 * Applies to CREATE and RESET only. Existing accounts are never locked out by
 * this — rotating them is Royi's call, with `npm run account:audit` to find
 * them and `npm run account:create` to replace them.
 */

export const MIN_PASSWORD_LENGTH = 12;

/**
 * Words that must never appear inside a credential for this system. Short and
 * product-specific on purpose: this is a floor against "medcomm1234", not a
 * dictionary check.
 */
export const PASSWORD_DENY_TERMS = [
  'password',
  'medcomm',
  'heather',
  'welcome',
  'letmein',
  'changeme',
  'qwerty',
  '123456',
] as const;

export interface PasswordPolicyOptions {
  /** The account's username/email — a password may not be or contain it. */
  username?: string | null;
  /** Extra denied terms for this deployment, e.g. the organization name. */
  extraDenyTerms?: string[];
}

export interface PasswordPolicyResult {
  ok: boolean;
  /** User-facing, specific enough to act on and never revealing the rule set. */
  reason?: string;
}

/** Leading/trailing whitespace is a real, common cause of "wrong password". */
export function hasEdgeWhitespace(value: string): boolean {
  return value !== value.trim();
}

export const EDGE_WHITESPACE_HINT =
  'Check for a space at the start or end of your password.';

/** The local part of an email, which is what people actually type as a username. */
function usernameCandidates(username?: string | null): string[] {
  const raw = (username ?? '').trim().toLowerCase();
  if (!raw) return [];
  const candidates = new Set<string>([raw]);
  const at = raw.indexOf('@');
  if (at > 0) candidates.add(raw.slice(0, at));
  return [...candidates].filter((candidate) => candidate.length >= 3);
}

/**
 * Is this password acceptable for a NEW credential?
 *
 * Deliberately not a strength meter: length, not-the-username, and a small
 * deny list. Complexity rules push people toward "Passw0rd!" and a sticky note.
 */
export function validateNewPassword(
  password: string,
  options: PasswordPolicyOptions = {}
): PasswordPolicyResult {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, reason: 'Enter a password.' };
  }
  if (hasEdgeWhitespace(password)) {
    return { ok: false, reason: EDGE_WHITESPACE_HINT };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      reason: `Use at least ${MIN_PASSWORD_LENGTH} characters. A short phrase you can remember works well.`,
    };
  }

  const lowered = password.toLowerCase();

  for (const candidate of usernameCandidates(options.username)) {
    if (lowered === candidate || lowered.includes(candidate)) {
      return { ok: false, reason: 'Your password cannot contain your username or email.' };
    }
  }

  const denied = [
    ...PASSWORD_DENY_TERMS,
    ...(options.extraDenyTerms ?? []).map((term) => term.trim().toLowerCase()).filter(Boolean),
  ];
  for (const term of denied) {
    if (term && lowered.includes(term)) {
      return {
        ok: false,
        reason: 'That password contains a word that is too easy to guess for this system.',
      };
    }
  }

  return { ok: true };
}

/**
 * Does this look like a `kay/kay`-style account? Used by `account:audit` to
 * list accounts worth rotating — it never prints or stores the password, it
 * just asks the hash whether the username is the password.
 */
export async function passwordEqualsUsername(
  username: string,
  passwordHash: string,
  verify: (password: string, hash: string) => Promise<boolean>
): Promise<boolean> {
  for (const candidate of usernameCandidates(username)) {
    if (await verify(candidate, passwordHash)) return true;
  }
  return false;
}
