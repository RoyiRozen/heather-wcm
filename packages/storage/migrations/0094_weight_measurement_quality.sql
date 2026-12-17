-- 0094 (2026-08-25): how the weight was actually taken.
--
-- CTP #3 Block 2.2. Jeanette, Aug 21, on a patient reporting six pounds up:
-- "she had on her robe and was holding a cup of coffee." The number was real;
-- the measurement was not comparable. A nonstandard reading STILL escalates
-- per tier — the care team simply needs to see the caveat next to it, rather
-- than a clean number that sends someone to the home for a bathrobe.
--
-- 'standard'    = same scale, morning, before breakfast, light clothes
-- 'nonstandard' = the patient described something different (note carries what)
-- 'unknown'     = not asked, or the patient did not know
--
-- Additive + idempotent. Existing rows stay NULL and read as "not asked".
ALTER TABLE "weight_logs" ADD COLUMN IF NOT EXISTS "measurement_quality" varchar(20);
ALTER TABLE "weight_logs" ADD COLUMN IF NOT EXISTS "measurement_note" text;
