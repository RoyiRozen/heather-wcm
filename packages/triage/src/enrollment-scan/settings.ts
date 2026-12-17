/**
 * Enrollment scan kill switch (PLAN section 3.1). The only env read in the pure
 * enrollment-scan modules. Read on every request (no caching), so flipping the
 * variable and restarting is enough. Not a FEATURE_* flag.
 */

/** ENROLLMENT_SCAN kill switch: on unless the value is off, false or 0 (trimmed, any case). */
export function isEnrollmentScanEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.ENROLLMENT_SCAN ?? '').trim().toLowerCase();
  return !(value === 'off' || value === 'false' || value === '0');
}
