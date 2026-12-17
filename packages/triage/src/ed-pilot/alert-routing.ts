/**
 * ED alert routing (ED pilot program 2026-10-16, PLAN 6.6.5, invariant 5).
 * Always on: not behind ED_SAFETY_OPS.
 *
 * Today one roster per organization is paged (`on_call_clinicians:<orgId>`), so
 * an ED study alert in the WCM org paged the CTP (heart failure) list. An alert
 * for a patient on an ED protocol pages ONLY the department roster
 * `on_call_clinicians:<orgId>:ed`, never the org, CTP or global list (and never
 * DEFAULT_ON_CALL_PHONE). An empty ED roster means no page: the row is still
 * created and shown on the dashboard with `notification_skip_reason`.
 *
 * Who counts as an ED patient for paging (decided at paging time):
 *  1. A keyed ED diagnosis on the patient row (`patients.ed_diagnosis` is one of
 *     the three study keys). Synchronous: the row is already loaded by the
 *     paging chokepoint, so no extra I/O sits before the page. Every WCM study
 *     patient carries one today (the RA picks the condition at enrollment).
 *  2. Otherwise, for a `conditionRoute = 'general'` patient only: an ED preset
 *     (`ed_*`, any status) on one of the patient's protocols. One lookup, only
 *     for unkeyed non-HF patients, so a heart failure page never waits on it.
 *     `ed_wound_care` is excluded on purpose: wound care is not in the study
 *     (D17) and its paging stays exactly as it was.
 *  3. If that lookup fails, the patient's own ED-lane test decides (ED protocol
 *     switch on and `conditionRoute = 'general'`, the same test the ED voice and
 *     text lanes use). That basis, `ed_lane_fallback`, is only a GUESS: wound
 *     care, TCM and every other unkeyed general patient pass the same test.
 *     Review R2 P1-2: a guess never suppresses a page. Outside the ED hours it
 *     is paged anyway; inside, the ED roster is paged when it is filled, and
 *     otherwise the page goes where it went before this program (the org
 *     roster, then the global list). Only a KNOWN ED patient (keyed diagnosis
 *     or an ED preset, `isKnownEdAlertBasis`) is held to the ED roster and the
 *     hours (invariant 5).
 *
 * Pure: no I/O, env read only through the explicit argument.
 */

type Env = NodeJS.ProcessEnv;

/** The three keyed ED study diagnoses (mirrors ED_DIAGNOSIS_KEYS in apps/api; a test pins the two equal). */
export const ED_ALERT_DIAGNOSIS_KEYS: readonly string[] = [
  'abdominal_pain_normal_workup',
  'chest_pain_normal_workup',
  'infection_antibiotics',
];

/** The wound-care preset (mirrors ED_WOUND_CARE_PRESET_KEY in storage). Not routed as an ED study alert. */
export const ED_ALERT_EXCLUDED_PRESET_KEYS: readonly string[] = ['ed_wound_care'];

/** Why nobody was paged on purpose (escalations.notification_skip_reason, migration 0120). */
export type NotificationSkipReason = 'outside_hours' | 'no_ed_roster';

export type EdAlertBasis = 'ed_diagnosis' | 'ed_preset' | 'ed_lane_fallback';

/**
 * A KNOWN ED patient: a keyed diagnosis or an ED preset. `ed_lane_fallback`
 * (the preset lookup failed) is a guess and is not known (R2 P1-2, P2-7).
 */
export function isKnownEdAlertBasis(basis: EdAlertBasis | null | undefined): boolean {
  return basis === 'ed_diagnosis' || basis === 'ed_preset';
}

export function isEdAlertDiagnosisKey(value: unknown): boolean {
  return typeof value === 'string' && ED_ALERT_DIAGNOSIS_KEYS.includes(value);
}

/** An `ed_*` preset that routes as an ED alert (wound care excluded). */
export function isEdAlertPresetKey(presetKey: string | null | undefined): boolean {
  return (
    typeof presetKey === 'string' &&
    presetKey.startsWith('ed_') &&
    !ED_ALERT_EXCLUDED_PRESET_KEYS.includes(presetKey)
  );
}

/** ED_DISCHARGE_PROTOCOL_ENABLED with the same parse as apps/api feature-flags (1/true/yes/on). */
export function edDischargeProtocolSwitchOn(env: Env = process.env): boolean {
  const raw = (env.ED_DISCHARGE_PROTOCOL_ENABLED ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export interface EdAlertRowInput {
  edDiagnosis?: string | null;
  conditionRoute?: string | null;
}

/**
 * The synchronous first step: decided from the loaded row alone, or
 * `check_preset` when the preset lookup must decide.
 */
export function edAlertRowDecision(
  patient: EdAlertRowInput | null | undefined
): { kind: 'ed'; basis: 'ed_diagnosis' } | { kind: 'not_ed' } | { kind: 'check_preset' } {
  if (!patient) return { kind: 'not_ed' };
  if (isEdAlertDiagnosisKey(patient.edDiagnosis)) return { kind: 'ed', basis: 'ed_diagnosis' };
  if (patient.conditionRoute === 'general') return { kind: 'check_preset' };
  return { kind: 'not_ed' };
}

/**
 * Combine the row with the preset lookup. `presetKeys` null = the lookup failed:
 * the ED-lane test decides (see the header).
 */
export function decideEdAlertPatient(
  patient: EdAlertRowInput | null | undefined,
  presetKeys: ReadonlyArray<string | null | undefined> | null,
  env: Env = process.env
): { isEd: boolean; basis: EdAlertBasis | null } {
  const row = edAlertRowDecision(patient);
  if (row.kind === 'ed') return { isEd: true, basis: row.basis };
  if (row.kind === 'not_ed') return { isEd: false, basis: null };
  if (presetKeys === null) {
    return edDischargeProtocolSwitchOn(env)
      ? { isEd: true, basis: 'ed_lane_fallback' }
      : { isEd: false, basis: null };
  }
  return presetKeys.some((k) => isEdAlertPresetKey(k))
    ? { isEd: true, basis: 'ed_preset' }
    : { isEd: false, basis: null };
}
