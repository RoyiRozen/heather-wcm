-- 0071: When the baseline weight was actually measured (MED-17)
--
-- `patients.baseline_weight_lbs` records a number with no date attached, so the
-- weight comparison logic has to GUESS when it was true: it falls back to
-- discharge_date, then consented_at, then created_at
-- (weight-log-evaluation.ts, evaluateWeightLogForPatient). Those are all dates
-- when a record was created, not when anyone stood on a scale. A baseline
-- charted a week before discharge, compared against a reading today, produces a
-- window that is wrong by days — and the Daniels tier thresholds are defined in
-- terms of that window (2-3 lb overnight, 5 lb in a week).
--
-- This column carries the real measurement date so the comparison window is a
-- fact rather than an inference. NULL keeps today's fallback chain, so existing
-- rows behave exactly as they do now.
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS baseline_weight_as_of timestamp;
