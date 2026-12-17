/**
 * ED pilot program (WS-F, 2026-10-16): small pure helpers for the dashboard.
 * Fixed words only.
 */

/** F12: the patient asked Heather not to text them (caseContext.contactPreferences.texts === false). */
export function patientAsksNoTexts(caseContext: unknown): boolean {
  let ctx: unknown = caseContext;
  if (typeof ctx === 'string') {
    try {
      ctx = JSON.parse(ctx);
    } catch {
      return false;
    }
  }
  if (!ctx || typeof ctx !== 'object') return false;
  const prefs = (ctx as { contactPreferences?: unknown }).contactPreferences;
  return Boolean(prefs && typeof prefs === 'object' && (prefs as { texts?: unknown }).texts === false);
}

export const NO_TEXTS_BADGE = 'No texts (patient asked)';
