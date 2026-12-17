/**
 * clinical_reviewer route lockdown (CS5) — pure, testable without Express.
 *
 * The clinical_reviewer role exists for one thing: the Clinical Studio.
 * Reviewers must never see real-patient PHI surfaces, so instead of opting
 * routes OUT, this is a hard allowlist enforced inside requireAuth — every
 * authenticated API request from a reviewer that is not on it is rejected,
 * including routes added later (safe by default).
 *
 * Allowed:
 *   /api/clinical-studio/**   — the studio itself (its data is test-org only
 *                               by construction; its recording playback is the
 *                               studio-scoped endpoint, not the general one)
 *   /api/auth/**              — session plumbing (me, logout, profile
 *                               completion); login itself is unauthenticated
 *                               and never reaches this check.
 */
export const CLINICAL_REVIEWER_ROLE = 'clinical_reviewer';

export function isClinicalReviewerRole(role: string | null | undefined): boolean {
  return role === CLINICAL_REVIEWER_ROLE;
}

export function isApiRouteAllowedForClinicalReviewer(path: string): boolean {
  const clean = path.split('?')[0];
  if (clean === '/api/clinical-studio' || clean.startsWith('/api/clinical-studio/')) return true;
  if (clean === '/api/auth' || clean.startsWith('/api/auth/')) return true;
  return false;
}

/**
 * Staff roles that may run a Clinical Studio session (2026-08-24: the studio
 * moved out of the Admin console into My Patients, so it is clinician work
 * rather than an admin surface).
 *
 * Deliberately an explicit list, not "any authenticated user": the patient-
 * facing roles and any role added later must be opted in on purpose. The
 * studio-only `clinical_reviewer` seat is NOT here — it is handled separately
 * because it also carries the hard API allowlist above.
 */
export const STUDIO_STAFF_ROLES = ['admin', 'developer', 'reviewer', 'case_manager'] as const;

export function isStudioStaffRole(role: string | null | undefined): boolean {
  return (STUDIO_STAFF_ROLES as readonly string[]).includes(role ?? '');
}
