-- Cadence orchestrator enum additions. Kept separate because PostgreSQL
-- cannot use newly-added enum values in the transaction that adds them.

ALTER TYPE cadence_recommendation_value ADD VALUE IF NOT EXISTS 'push_1_day';
ALTER TYPE cadence_recommendation_value ADD VALUE IF NOT EXISTS 'push_2_days';
ALTER TYPE cadence_recommendation_value ADD VALUE IF NOT EXISTS 'push_3_days';
ALTER TYPE cadence_recommendation_value ADD VALUE IF NOT EXISTS 'schedule_call';
ALTER TYPE cadence_recommendation_status ADD VALUE IF NOT EXISTS 'applied';
ALTER TYPE cadence_recommendation_status ADD VALUE IF NOT EXISTS 'reverted';
