/**
 * ED pilot readiness program (2026-10-16): every switch the program adds, in one
 * pure file. Read on every call (no caching), so changing the variable and
 * restarting is enough. Plan: docs/ed-pilot-2026-10-16/PLAN.md section 4.1.
 *
 * Two parse conventions, both trimmed and case-insensitive:
 * - "on" switches (kill switches) follow the enrollment-scan pattern: OFF only
 *   for `off`, `false` or `0`; anything else, including unset, is ON.
 * - "off" switches are ON only for `on`, `true`, `1` or `yes`.
 *
 * FEATURE_ED_CALL_PLAN is a registered FEATURE_* flag (apps/api/src/lib/feature-flags.ts,
 * default OFF); its org allow-list lives here because the pure call-plan code reads it.
 */

type Env = NodeJS.ProcessEnv;

function onUnlessOff(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return !(v === 'off' || v === 'false' || v === '0');
}

function offUnlessOn(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'on' || v === 'true' || v === '1' || v === 'yes';
}

/** WS-B. ED_WHERE_TO_GO: the three-column where-to-go table, the resolver and the numbers block. ON by default. */
export function isEdWhereToGoEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.ED_WHERE_TO_GO);
}

/** WS-C. ED_TEACHBACK_ONE_PASS: teach-back v3 (one pass, by topic, across touchpoints). ON by default. */
export function isEdTeachbackOnePassEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.ED_TEACHBACK_ONE_PASS);
}

/** WS-C. ED_STUDY_ASSESSMENT: the IRB 10-item block before and after the teach-back. OFF by default (O1). */
export function isEdStudyAssessmentEnabled(env: Env = process.env): boolean {
  return offUnlessOn(env.ED_STUDY_ASSESSMENT);
}

/**
 * WS-F. ED_SAFETY_OPS: hours, the post-emergency text, contact preference, ED
 * voicemail, safe daily limits and the one-instruction rule. ON by default.
 * The ED roster split, the medicine-name fix and the pharmacist fix are NOT behind
 * this switch (always on).
 */
export function isEdSafetyOpsEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.ED_SAFETY_OPS);
}

/** WS-F. ED_DAY7_HEATHER_SURVEY: Heather asks the IRB usability items herself on Day 7. OFF (stub, O12). */
export function isEdDay7HeatherSurveyEnabled(env: Env = process.env): boolean {
  return offUnlessOn(env.ED_DAY7_HEATHER_SURVEY);
}

/** WS-G. VOICE_ECHO_TRANSCRIPT_GUARD: echoes of Heather never count as the patient's words. ON by default. */
export function isVoiceEchoTranscriptGuardEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.VOICE_ECHO_TRANSCRIPT_GUARD);
}

/** Default org slugs for FEATURE_ED_CALL_PLAN when ED_CALL_PLAN_ORG_SLUGS is unset or empty. */
export const ED_CALL_PLAN_DEFAULT_ORG_SLUGS: readonly string[] = ['demo', 'clinical-studio'];

/**
 * WS-D. ED_CALL_PLAN_ORG_SLUGS (comma list): orgs where the papers-first call plan runs
 * while FEATURE_ED_CALL_PLAN is on. Never widened to `wcm` before the Oct 26 go/no-go (O9).
 */
export function edCallPlanOrgSlugs(env: Env = process.env): Set<string> {
  const tokens = (env.ED_CALL_PLAN_ORG_SLUGS ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  return new Set(tokens.length > 0 ? tokens : ED_CALL_PLAN_DEFAULT_ORG_SLUGS);
}

/** D8 default window, patient-local, used when the org has no `ed_active_hours:<orgId>` setting. */
export const ED_ACTIVE_HOURS_DEFAULT = { start: '09:00', end: '21:00' } as const;

/** D9: minutes after an emergency escalation before the check-in text (setting range 10 to 15). */
export const ED_POST_EMERGENCY_TEXT_MINUTES_DEFAULT = 12;
export const ED_POST_EMERGENCY_TEXT_MINUTES_MIN = 10;
export const ED_POST_EMERGENCY_TEXT_MINUTES_MAX = 15;

/** ED_POST_EMERGENCY_TEXT_MINUTES (10 to 15; anything else falls back to 12). */
export function edPostEmergencyTextMinutes(env: Env = process.env): number {
  const n = Number.parseInt((env.ED_POST_EMERGENCY_TEXT_MINUTES ?? '').trim(), 10);
  if (!Number.isFinite(n)) return ED_POST_EMERGENCY_TEXT_MINUTES_DEFAULT;
  if (n < ED_POST_EMERGENCY_TEXT_MINUTES_MIN || n > ED_POST_EMERGENCY_TEXT_MINUTES_MAX) {
    return ED_POST_EMERGENCY_TEXT_MINUTES_DEFAULT;
  }
  return n;
}

/** Fixed numbers every ED numbers block may carry (6.2.2). Never replaced by a paper number. */
export const POISON_CONTROL_PHONE = '1-800-222-1222';
export const EMERGENCY_NUMBER = '911';

/** One line per switch for logs and the build report (ids only, never PHI). */
export function edPilotSwitchSnapshot(env: Env = process.env): Record<string, boolean> {
  return {
    ED_WHERE_TO_GO: isEdWhereToGoEnabled(env),
    ED_TEACHBACK_ONE_PASS: isEdTeachbackOnePassEnabled(env),
    ED_STUDY_ASSESSMENT: isEdStudyAssessmentEnabled(env),
    ED_SAFETY_OPS: isEdSafetyOpsEnabled(env),
    ED_DAY7_HEATHER_SURVEY: isEdDay7HeatherSurveyEnabled(env),
    VOICE_ECHO_TRANSCRIPT_GUARD: isVoiceEchoTranscriptGuardEnabled(env),
  };
}
