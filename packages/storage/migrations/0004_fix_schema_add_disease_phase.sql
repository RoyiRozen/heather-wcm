DO $$ BEGIN
    CREATE TYPE "public"."disease_phase" AS ENUM('post-acute-followup', 'active-disease', 'preventive-wellness', 'unknown');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "disease_phase" "disease_phase" DEFAULT 'unknown';
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "disease_phase_since" timestamp;

