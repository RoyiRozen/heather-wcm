/**
 * Role-based view access (CC-13: care-manager view vs admin view).
 *
 * Staff logins carry one of the varchar values on `users.role`:
 *   'admin'        — full Clinician Dashboard plus every admin surface
 *                    (evals, billing, governance, playground, reviews, ...).
 *   'case_manager' — the care-manager role. This is deliberately the REUSED
 *                    existing non-admin clinical-staff role (it is the users
 *                    table default and the role `requireClinicalStaff` admits
 *                    on the API), so no schema change or new middleware was
 *                    needed. Care managers get the simplified home page and
 *                    never see admin surfaces.
 *   'reviewer'     — conversation-QA reviewers (see requireReviewAccess on
 *                    the API); they keep the standard clinician view plus
 *                    the Reviews tab.
 *
 * This module is pure on purpose so route visibility can be unit-tested
 * without any React infra (run with `tsx --test`). Final care-manager scope
 * iterates after the D-8 design session with Brock's care managers.
 */

export function isCareManager(role: string | null | undefined): boolean {
  return role === 'case_manager';
}

/**
 * 'clinical_reviewer' — Clinical Studio judge-training seats (CS5). Sees ONLY
 * the studio: no patient lists, no pilot dashboards, no admin controls. The
 * API enforces the same lockdown server-side (requireAuth hard allowlist), so
 * this view gating is presentation, not the security boundary.
 */
export function isClinicalReviewer(role: string | null | undefined): boolean {
  return role === 'clinical_reviewer';
}

/** The only routes a clinical_reviewer can land on; everything else → /studio. */
export function isRouteAllowedForClinicalReviewer(path: string): boolean {
  return path === '/' || path === '/dashboard' || path === '/studio';
}

export function canSeeAdminSurfaces(role: string | null | undefined): boolean {
  return role === 'admin';
}

export function canReviewConversations(role: string | null | undefined): boolean {
  return role === 'admin' || role === 'reviewer' || role === 'developer';
}

/**
 * 'developer' — the engineering on-call for clinician feedback (currently
 * Royi and Rishabh). Developers get the review surfaces, the notification
 * bell, and prompt-revision approval. Admins are always a superset.
 */
export function isDeveloper(role: string | null | undefined): boolean {
  return role === 'developer' || role === 'admin';
}

export function canApprovePromptRevisions(role: string | null | undefined): boolean {
  return isDeveloper(role);
}

/**
 * Route allowlist for the care-manager view. Everything not listed here
 * (admin dashboard, evals, LangSmith, feedback, reviews, playground/analytics,
 * pilot metrics/billing/governance) is hidden for care managers and redirects
 * to their home.
 *
 * Allowed:
 *   /                                    → care-manager home
 *   /dashboard                           → care-manager home
 *   /escalations                         → escalation alerts list
 *   /patient-enrollment                  → enroll a patient + upload/correct
 *                                          their discharge summary
 *   /clinician-dashboard/alert/:id       → escalation-first AlertActionScreen
 *   /clinician-dashboard/patient/:id     → patient profile
 *   /patient/:id                         → legacy patient detail
 *   /interaction/:id/summary             → interaction summary (linked from alerts)
 *   /clinician-dashboard/heather-activity → Heather's weekly activity rollup
 *                                          (Laura's units; read-only lens)
 *   /clinician-dashboard/population-conductor → who needs a human today
 *   /clinician-dashboard/appointment-follow-ups → appointment follow-up loops
 *                                          (reminders → attendance; org-scoped)
 *   /clinician-dashboard/sdoh-codes      → SDOH code bank (suggested Z-codes to
 *                                          review + copy; org-scoped)
 *   /clinician-dashboard/discharge-photos → Patient-sent papers (discharge
 *                                          photos to review; org-scoped)
 *   /clinician-dashboard/patient-summaries → Visit summaries (after-call texts
 *                                          to approve; org-scoped)
 *   /clinician-dashboard/billing-simulation → billing simulation (fictional HF
 *                                          archetype; no patient data)
 *   /clinician-dashboard/ed-tester-guide  → ED tester guide (static; hides
 *                                          unless admin or ED department)
 *   /studio                              → Clinical Studio (test-org scenario
 *                                          calls + scoring; no real PHI)
 *
 * Enrollment is deliberately included: entering a patient and correcting what
 * the parser read off their discharge summary is the care manager's own work,
 * and the API already admits them (`requireClinicalStaff` allows case_manager),
 * so blocking the route only meant the person doing the intake had to ask an
 * admin to do it for them.
 */
export function isRouteAllowedForCareManager(path: string): boolean {
  if (path === '/' || path === '/dashboard') return true;
  if (path === '/escalations') return true;
  if (path === '/patient-enrollment') return true;
  if (/^\/clinician-dashboard\/(alert|patient)\/.+/.test(path)) return true;
  if (/^\/patient\/.+/.test(path)) return true;
  if (/^\/interaction\/.+\/summary$/.test(path)) return true;
  if (path === '/clinician-dashboard/heather-activity') return true;
  if (path === '/clinician-dashboard/population-conductor') return true;
  // Appointment follow-ups: closing these loops (rebooking a missed visit,
  // confirming attendance) is the care manager's own work; the API org-scopes it.
  if (path === '/clinician-dashboard/appointment-follow-ups') return true;
  // SDOH code bank: reviewing and documenting what patients reported is care-team
  // work; the API org-scopes it and accept/dismiss require clinical staff.
  if (path === '/clinician-dashboard/sdoh-codes') return true;
  // Patient-sent papers: reviewing discharge photos patients texted is care-team
  // work; the API org-scopes it and the review requires clinical staff.
  if (path === '/clinician-dashboard/discharge-photos') return true;
  // Visit summaries: approving the after-call text a patient gets is care-team
  // work; the API org-scopes it and review requires clinical staff.
  if (path === '/clinician-dashboard/patient-summaries') return true;
  // Resolution ledger ("What Heather handled"): the care manager's own queue of
  // what is still theirs to own; the API org-scopes it and de-identifies rows.
  if (path === '/clinician-dashboard/resolution-ledger') return true;
  // Billing simulation: built to be shown to the care team, and it reads no
  // patient data (a pure run over a fictional archetype).
  if (path === '/clinician-dashboard/billing-simulation') return true;
  // Episode simulation: the navigator's own view of one patient over seven
  // days, and like the billing simulation it reads no patient data.
  if (path === '/clinician-dashboard/episode-simulation') return true;
  // Navigator queue: the exceptions Heather could not close herself, each
  // with a proposed action; org-scoped and PHI-light (initials + short id).
  if (path === '/clinician-dashboard/navigator') return true;
  // Pathway scoreboard: the pathway's weekly numbers, org-scoped.
  if (path === '/clinician-dashboard/pathway') return true;
  // ED knowledge-bank content gaps: ED-department care managers write the
  // approved answers' source material; the API admits admin + department 'ed'.
  if (path === '/clinician-dashboard/content-gaps') return true;
  // ED episode closures: ED clinicians review and approve the closure note;
  // the API admits admin + department 'ed' and org-scopes every row.
  if (path === '/clinician-dashboard/episode-closures') return true;
  // ED tester guide: static how-to for the ED team; the page itself hides
  // unless /api/ed-knowledge/status admits the user (admin + department 'ed').
  if (path === '/clinician-dashboard/ed-tester-guide') return true;
  // Clinical Studio moved out of Admin into My Patients (2026-08-24): running
  // a scenario call against the test org and scoring it is clinician work, and
  // the studio touches no real-patient data, so care managers get it too.
  if (path === '/studio') return true;
  return false;
}
