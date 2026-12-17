/**
 * Triage decision switches (docs/triage-decision/PLAN.md). Read per call, never
 * at import. Default off: no model call, no row, no I/O.
 *
 *   TRIAGE_DECISION_MODE       off (default) | shadow | live.
 *                              "shadow" runs the new decision beside today's
 *                              logic and records both; what Heather says does
 *                              not change. "live" lets the new decision choose
 *                              what Heather says on ED at-home phone calls
 *                              (activation.ts), and keeps shadowing the rest.
 *   TRIAGE_DECISION_ORG_SLUGS  which organizations (default demo,clinical-studio).
 *   TRIAGE_DECISION_TIMEOUT_MS the model's time limit (default 8000; was 4000
 *                              until Nov 27, 2026: 2 of the week's 5 calls hit
 *                              it, and Brock's lists made the prompt longer).
 */
export type TriageDecisionMode = 'off' | 'shadow' | 'live';

type Env = Record<string, string | undefined>;

export function triageDecisionMode(env: Env = process.env): TriageDecisionMode {
  const value = (env.TRIAGE_DECISION_MODE ?? '').trim().toLowerCase();
  return value === 'shadow' || value === 'live' ? value : 'off';
}

export function triageDecisionOrgSlugs(env: Env = process.env): ReadonlySet<string> {
  const raw = env.TRIAGE_DECISION_ORG_SLUGS ?? 'demo,clinical-studio';
  return new Set(raw.split(',').map((slug) => slug.trim().toLowerCase()).filter(Boolean));
}

export function triageDecisionTimeoutMs(env: Env = process.env): number {
  const value = Number(env.TRIAGE_DECISION_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 500 && value <= 15000 ? Math.round(value) : 8000;
}

/** The second try after a model timeout (live.ts). */
export const TRIAGE_RETRY_AFTER_TIMEOUT_MS = 4000;

/**
 * Nov 27, 2026 (Hal Jordan run 4): the whole live decision, retry included,
 * fits in this budget, and the call waits for assess_ed_symptom a little longer
 * than it (realtime.ts), so the answer always reaches Heather. Before, the call
 * gave up at 6 s while the decision was allowed 8 s, and a 7 s YELLOW arrived
 * after Heather had already said 911.
 */
export function triageLiveBudgetMs(env: Env = process.env): number {
  return triageDecisionTimeoutMs(env) + TRIAGE_RETRY_AFTER_TIMEOUT_MS;
}

/** How long the call waits for assess_ed_symptom on a live triage call. */
export function triageLiveToolWaitMs(env: Env = process.env): number {
  return triageLiveBudgetMs(env) + 1500;
}
