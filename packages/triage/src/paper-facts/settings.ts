/**
 * PAPER_FACTS kill switch (PLAN section 3.1). The only env read in the pure
 * paper-facts modules. Read on every call (no caching), so flipping the variable
 * and restarting is enough. Not a FEATURE_* flag; same shape as ENROLLMENT_SCAN.
 * Owner: the lead (Wave 0).
 */

/** PAPER_FACTS kill switch: on unless the value is off, false or 0 (trimmed, any case). */
export function isPaperFactsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.PAPER_FACTS ?? '').trim().toLowerCase();
  return !(value === 'off' || value === 'false' || value === '0');
}
