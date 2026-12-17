-- 0075: "No fluid restriction prescribed" as a first-class state
--
-- 0072 added fluid_target_ml as a plain nullable integer, which collapses two
-- clinically different situations into one NULL:
--
--   * nobody has entered the patient's target yet (a data gap), and
--   * the physician deliberately did NOT restrict this patient's fluids.
--
-- Dr. Jawad's review called this out directly: some heart-failure patients have
-- no restriction at all. Today they are indistinguishable from a missing field,
-- so Heather says "I don't have your specific target" to a patient who has
-- correctly been given none, and the excessive-intake flag still fires on them.
--
-- This column makes the second case sayable. TRUE means "restriction reviewed
-- and deliberately not prescribed" — NOT "unknown". The default is FALSE so
-- every existing row keeps its current meaning (target present, or data gap).
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE hf_patient_profiles
  ADD COLUMN IF NOT EXISTS fluid_restriction_waived boolean NOT NULL DEFAULT false;
