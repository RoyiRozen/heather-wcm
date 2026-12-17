/**
 * Canonical e-mail normalization for identity comparison (Block 14, 2026-08-18).
 *
 * Login and registration used to compare e-mail EXACTLY against a case-
 * sensitive unique column, so "Kay@wcm.org" and "kay@wcm.org" were different
 * accounts and a stray trailing space from a phone keyboard was a failed login.
 * Care managers logging in from a phone hit both.
 *
 * Rule: trim + lowercase, applied at the repository boundary (every lookup) and
 * on create (every new row), so it cannot be forgotten by a caller. The PASSWORD
 * is never normalized — case-sensitive by design.
 *
 * Note: RFC 5321 technically allows a case-sensitive local part; no real mail
 * provider honours it and treating it as significant only creates duplicate
 * accounts, so it is deliberately ignored here.
 */
export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}
