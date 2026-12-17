/**
 * Feature Flags Configuration
 * Controls which features are enabled/disabled in the app
 */

export const features = {
  /**
   * Enable patient message generator in playground
   * Allows simulating patient responses for testing
   */
  enablePatientGenerator: import.meta.env.VITE_ENABLE_PATIENT_GENERATOR === 'true',

  /**
   * Enable the redesigned widget-based dashboard as the homepage.
   * When false, the old patient-list dashboard is shown at /.
   * Set VITE_REDESIGNED_DASHBOARD=true to enable.
   */
  redesignedDashboard: import.meta.env.VITE_REDESIGNED_DASHBOARD !== 'false',

  /**
   * Enable the Clinician Dashboard — the bold redesigned clinician home
   * with the High-Risk Patient Queue, patient profile + Heather summary rail,
   * and the alert / follow-up action screen. This is now the default homepage
   * at /dashboard; set VITE_CARE_TEAM_COMMAND_CENTER=false to fall back to the
   * legacy dashboard.
   */
  careTeamCommandCenter: import.meta.env.VITE_CARE_TEAM_COMMAND_CENTER !== 'false',

  /**
   * Temporary compatibility flag for the existing Edit Patient modal behavior.
   * When true, the modal fills missing demographics with deterministic synthetic
   * defaults so older demo/testing flows keep working.
   *
   * Pilot P0-9: default flipped to OFF — missing values stay missing and render
   * as "Not recorded" (deriveDemographics). Set
   * VITE_EDIT_PATIENT_SYNTHETIC_DEFAULTS=true explicitly for demo environments.
   */
  editPatientSyntheticDefaults: import.meta.env.VITE_EDIT_PATIENT_SYNTHETIC_DEFAULTS === 'true',

  /**
   * Patient-scoped developer controls for time travel, checkpoints, and memory
   * processing. Enabled automatically in local Vite dev; production builds must
   * opt in explicitly and should only do so against databases with dev tables.
   */
  devPatientTools: import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEV_PATIENT_TOOLS === 'true',

  /**
   * Doc 11 PR-6: enrollment maps riskScore → HF cascade tier preset
   * (red→high, yellow→standard, green→low), with a clinician-overridable
   * Care Journey selector. OFF = every enrollment keeps the ED 3-day preset.
   * The hf_postdischarge_* presets must be seeded before enabling.
   */
  hfTierEnrollment: import.meta.env.VITE_HF_TIER_ENROLLMENT === 'true',

  /**
   * Doc 12 PR-D: per-organization dashboard branding — the header shows
   * "MedComm for <org>" with the org logo from the login response. OFF =
   * MedComm-only branding (today).
   */
  orgBranding: import.meta.env.VITE_ORG_BRANDING === 'true',
};

/**
 * Check if a feature is enabled
 */
export function isFeatureEnabled(feature: keyof typeof features): boolean {
  return features[feature];
}
