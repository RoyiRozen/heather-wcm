-- 0057: Cadence orchestrator new moves (doc 11 §3c / PR-5)
--
-- Four additions to cadence_recommendation_value:
--   add_recheck_tomorrow   → create a focused recheck call next local day
--   add_med_change_safety  → create a +7d post-med-change safety call
--   propose_tier_up        → tier change proposal (human-approved, never auto)
--   propose_tier_down      → tier change proposal (human-approved, never auto)
--
-- Additive + idempotent. PG ≥12 allows ADD VALUE in a transaction as long as
-- the new value is not used in the same transaction (it isn't — values are
-- only written by the app afterwards).

ALTER TYPE "cadence_recommendation_value" ADD VALUE IF NOT EXISTS 'add_recheck_tomorrow';
ALTER TYPE "cadence_recommendation_value" ADD VALUE IF NOT EXISTS 'add_med_change_safety';
ALTER TYPE "cadence_recommendation_value" ADD VALUE IF NOT EXISTS 'propose_tier_up';
ALTER TYPE "cadence_recommendation_value" ADD VALUE IF NOT EXISTS 'propose_tier_down';
