-- 0072: Personal fluid and sodium targets (MED-19)
--
-- The prompt already has a "Target honesty" rule: Heather may state a specific
-- fluid or sodium number ONLY if that exact number is in the patient's context,
-- and must otherwise say she does not have it and ask what the care team said.
-- That rule has been correct and permanently inert, because no column ever held
-- the number — so every patient conversation about fluids ended in "I don't have
-- your specific target."
--
-- These two columns are what activate it. Once populated, extractHfProfileContext
-- renders them in the clinical context (in CUPS for fluids, 1 cup = 240 ml) and
-- the existing rule starts producing real, patient-specific guidance with ZERO
-- prompt changes.
--
-- Stored in clinical units (ml, mg) because that is how they are prescribed and
-- charted; the cups conversion happens at render time, not in the database.
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE hf_patient_profiles
  ADD COLUMN IF NOT EXISTS fluid_target_ml integer;

ALTER TABLE hf_patient_profiles
  ADD COLUMN IF NOT EXISTS sodium_target_mg integer;
