/**
 * The password rules shown on the sign-up screen (Nov 6, 2026). They mirror the
 * server's policy for new accounts (packages/common/src/password-policy.ts);
 * the server still decides, this only shows the person what it will check.
 */

export const MIN_PASSWORD_LENGTH = 12;

/** Same words the server refuses inside a new password. */
const EASY_WORDS = ['password', 'medcomm', 'heather', 'welcome', 'letmein', 'changeme', 'qwerty', '123456'];

export interface PasswordRuleCheck {
  key: 'length' | 'edges' | 'email' | 'easy';
  label: string;
  met: boolean;
}

/** The email (and the part before the @) a password may not contain. */
function emailParts(email: string): string[] {
  const raw = email.trim().toLowerCase();
  if (!raw) return [];
  const parts = new Set([raw]);
  const at = raw.indexOf('@');
  if (at > 0) parts.add(raw.slice(0, at));
  return [...parts].filter((part) => part.length >= 3);
}

/** Each rule and whether this password meets it. `extraWords`: e.g. the organization's short name. */
export function checkPasswordRules(password: string, email: string, extraWords: string[] = []): PasswordRuleCheck[] {
  const lowered = password.toLowerCase();
  const easy = [...EASY_WORDS, ...extraWords.map((w) => w.trim().toLowerCase()).filter(Boolean)];
  return [
    { key: 'length', label: `At least ${MIN_PASSWORD_LENGTH} characters (a short phrase works well)`, met: password.length >= MIN_PASSWORD_LENGTH },
    { key: 'edges', label: 'No space at the start or end', met: password.length > 0 && password === password.trim() },
    {
      key: 'email',
      label: 'Does not contain your email or username',
      met: password.length > 0 && !emailParts(email).some((part) => lowered.includes(part)),
    },
    {
      key: 'easy',
      label: 'No easy-to-guess words like "password", "medcomm" or "123456"',
      met: password.length > 0 && !easy.some((word) => word && lowered.includes(word)),
    },
  ];
}
