DO $$ BEGIN
  CREATE TYPE "public"."clinical_concern_status" AS ENUM('active', 'improving', 'stable', 'resolved');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."clinical_concern_severity" AS ENUM('healthy', 'watch', 'urgent', 'emergency');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."clinical_concern_trajectory" AS ENUM('new', 'worsening', 'unchanged', 'improving', 'resolved');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "clinical_concerns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "canonical_key" varchar(160) NOT NULL,
  "category" varchar(60) NOT NULL,
  "title" varchar(200) NOT NULL,
  "status" "clinical_concern_status" DEFAULT 'active' NOT NULL,
  "current_severity" "clinical_concern_severity" DEFAULT 'watch' NOT NULL,
  "baseline_summary" text,
  "current_summary" text NOT NULL,
  "first_observed_at" timestamp NOT NULL,
  "last_observed_at" timestamp NOT NULL,
  "resolved_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinical_concerns_patient_key_uidx"
  ON "clinical_concerns" ("patient_id", "canonical_key");
CREATE INDEX IF NOT EXISTS "clinical_concerns_patient_status_idx"
  ON "clinical_concerns" ("patient_id", "status");
CREATE INDEX IF NOT EXISTS "clinical_concerns_patient_observed_idx"
  ON "clinical_concerns" ("patient_id", "last_observed_at");

ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "concern_id" uuid REFERENCES "clinical_concerns"("id") ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS "escalations_concern_id_idx" ON "escalations" ("concern_id");

CREATE TABLE IF NOT EXISTS "clinical_concern_observations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "concern_id" uuid NOT NULL REFERENCES "clinical_concerns"("id") ON DELETE CASCADE,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "escalation_id" uuid REFERENCES "escalations"("id") ON DELETE SET NULL,
  "source" varchar(40) NOT NULL,
  "trajectory" "clinical_concern_trajectory" NOT NULL,
  "severity" "clinical_concern_severity" NOT NULL,
  "summary" text NOT NULL,
  "evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "structured_value" jsonb,
  "observed_at" timestamp NOT NULL,
  "created_by" varchar(60) NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "clinical_concern_observations_concern_observed_idx"
  ON "clinical_concern_observations" ("concern_id", "observed_at");
CREATE INDEX IF NOT EXISTS "clinical_concern_observations_patient_observed_idx"
  ON "clinical_concern_observations" ("patient_id", "observed_at");
CREATE INDEX IF NOT EXISTS "clinical_concern_observations_transcript_idx"
  ON "clinical_concern_observations" ("transcript_id");
CREATE INDEX IF NOT EXISTS "clinical_concern_observations_escalation_idx"
  ON "clinical_concern_observations" ("escalation_id");
