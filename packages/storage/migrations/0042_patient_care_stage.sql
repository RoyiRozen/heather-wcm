-- Patient care-journey stage.
-- A finer-grained "where is the patient" than disease_phase, pulled into the
-- voice/SMS call context (alongside last-session memory + open loops) so the
-- agent continues from the right point instead of restarting intake.
-- Additive and idempotent (safe to re-run).

DO $$ BEGIN
    CREATE TYPE "public"."care_stage" AS ENUM (
        'enrollment',
        'early_stabilization',
        'decompensation',
        'recovery',
        'chronic_maintenance',
        'unknown'
    );
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "care_stage" "care_stage" DEFAULT 'unknown';
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "care_stage_since" timestamp;

CREATE INDEX IF NOT EXISTS "patients_care_stage_idx" ON "patients" ("care_stage");
