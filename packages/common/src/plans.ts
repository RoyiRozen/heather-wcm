/**
 * Plan catalog + entitlement caps (P0 commercial foundations).
 *
 * Single source of truth for what each plan allows. Consumed by:
 * - the Stripe webhook (apps/api/src/routes/billing.ts) when syncing subscriptions
 * - the scheduler pre-dial entitlement check (P1)
 * - enrollment seat/patient limit checks (P1)
 *
 * Lives in packages/common so both apps/api and packages/scheduler can import it
 * without a dependency cycle.
 *
 * Pricing (proposed, Royi adjusts pre-launch — see docs/plans/COMMERCIAL_LAUNCH_PLAN.md §3):
 * individual $49/mo or $490/yr; practice from $350/episode; health_system custom.
 */

export type PlanId =
    | 'individual_monthly'
    | 'individual_annual'
    | 'practice'
    | 'health_system'
    // Consumer Heather (2026-08-17): Poke-style tiers. Pro = Heather researches
    // and asks before anything happens; Autopilot = "proactive automations
    // that act on your behalf" (higher autonomy level on new goals). Both keep
    // the approve-irreversible gate in v1.
    | 'consumer_pro'
    | 'consumer_autopilot';

export interface PlanEntitlements {
    /** Total org members (Individual: 1 patient + up to 4 family/caregiver seats). */
    seatLimit: number;
    /**
     * Enrolled patients allowed. Practice: per-month cohort semantics (500/mo per
     * cohort) — monthly window enforcement lands with the P1 scheduler check.
     */
    patientLimit: number;
    /**
     * Fair-use voice minutes per calendar month. Enforced ONLY at the scheduler
     * pre-dial chokepoint: never cuts an in-progress call and never skips a
     * red-flag re-check (safety floor beats billing state).
     */
    voiceMinutesCap: number;
}

export const PLAN_ENTITLEMENTS: Record<PlanId, PlanEntitlements> = {
    individual_monthly: { seatLimit: 5, patientLimit: 1, voiceMinutesCap: 200 },
    individual_annual: { seatLimit: 5, patientLimit: 1, voiceMinutesCap: 200 },
    practice: { seatLimit: 25, patientLimit: 500, voiceMinutesCap: 60_000 },
    health_system: { seatLimit: 500, patientLimit: 100_000, voiceMinutesCap: 10_000_000 },
    consumer_pro: { seatLimit: 3, patientLimit: 1, voiceMinutesCap: 60 },
    consumer_autopilot: { seatLimit: 5, patientLimit: 1, voiceMinutesCap: 300 },
};

/** Consumer plans (Consumer Heather). */
export const CONSUMER_PLAN_IDS: readonly PlanId[] = ['consumer_pro', 'consumer_autopilot'] as const;
export function isConsumerPlan(plan: string | null | undefined): plan is 'consumer_pro' | 'consumer_autopilot' {
    return plan === 'consumer_pro' || plan === 'consumer_autopilot';
}

export function isPlanId(value: string): value is PlanId {
    return value in PLAN_ENTITLEMENTS;
}

export function entitlementsForPlan(plan: string): PlanEntitlements {
    return isPlanId(plan) ? PLAN_ENTITLEMENTS[plan] : PLAN_ENTITLEMENTS.individual_monthly;
}
