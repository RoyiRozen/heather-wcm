-- 0087 (2026-08-20): where the baseline weight came from, so a day-1
-- self-report never masquerades as the discharge weight (Dr. Jawad, Aug 19:
-- "an arbitrary weight on day one, as opposed to a comparative weight at
-- discharge, is just not as effective"). Additive + idempotent.
-- 'discharge_summary' | 'clinician' | 'first_self_report'.
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "baseline_weight_source" varchar(30);
