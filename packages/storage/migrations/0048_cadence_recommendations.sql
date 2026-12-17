-- Post-call cadence recommendations (2026-07-07, Royi <> Rishabh sync):
-- the post-call reasoning pass proposes the urgency of the NEXT contact
-- (same day / next day / 2 days / 3 days / keep protocol) from the completed
-- patient-status summary. Recommendation-only: the protocol's fixed
-- day-offsets (day 1/2/3/5) remain the source of truth until a clinician
-- (Dr. Jawad / Dr. Daniels — full override authority) explicitly accepts.
-- Every decision is captured as labeled data. Additive + idempotent.

DO $$ BEGIN
  CREATE TYPE "cadence_recommendation_status" AS ENUM ('proposed', 'accepted', 'overridden', 'expired');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "cadence_recommendation_value" AS ENUM ('same_day', 'next_day', 'in_2_days', 'in_3_days', 'keep_protocol');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "cadence_recommendations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "source_transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "summary_run_id" uuid REFERENCES "patient_status_summary_runs"("id") ON DELETE set null,
  "conversation_id" uuid,
  "recommendation" "cadence_recommendation_value" NOT NULL,
  "confidence" numeric(3,2),
  "rationale" text NOT NULL,
  "key_signals" jsonb,
  -- Concrete time the recommendation maps to at generation (null for keep_protocol).
  "proposed_scheduled_at" timestamp,
  -- Next pending call touchpoint at generation time (id + scheduledAt + label), for drift detection.
  "protocol_context" jsonb,
  "model" varchar(100),
  "config_version" varchar(100),
  "status" "cadence_recommendation_status" DEFAULT 'proposed' NOT NULL,
  -- Clinician decision (accept/override) — the labeled-data half.
  "decided_by_user_id" uuid,
  "decided_at" timestamp,
  "decision_note" text,
  "applied_touchpoint_id" uuid,
  "applied_scheduled_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "cadence_recommendations_source_transcript_unique"
  ON "cadence_recommendations" ("source_transcript_id");

CREATE INDEX IF NOT EXISTS "cadence_recommendations_patient_status_idx"
  ON "cadence_recommendations" ("patient_id", "status", "created_at");

CREATE INDEX IF NOT EXISTS "cadence_recommendations_status_created_idx"
  ON "cadence_recommendations" ("status", "created_at");
