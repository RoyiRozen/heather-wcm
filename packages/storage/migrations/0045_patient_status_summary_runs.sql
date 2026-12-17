DO $$ BEGIN
  CREATE TYPE "patient_status_summary_run_status" AS ENUM ('queued', 'running', 'completed', 'failed');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "patient_status_summary_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "source_transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "conversation_id" uuid NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE set null,
  "channel" varchar(10),
  "eligible_at" timestamp NOT NULL,
  "status" "patient_status_summary_run_status" DEFAULT 'queued' NOT NULL,
  "model" varchar(100),
  "config_version" varchar(100),
  "snapshot_json" jsonb,
  "conversation_highlights_json" jsonb,
  "input_summary" jsonb,
  "result_summary" jsonb,
  "error_message" text,
  "error_details" jsonb,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "patient_status_summary_runs_source_transcript_id_unique"
  ON "patient_status_summary_runs" ("source_transcript_id");

CREATE INDEX IF NOT EXISTS "patient_status_summary_runs_status_eligible_idx"
  ON "patient_status_summary_runs" ("status", "eligible_at");

CREATE INDEX IF NOT EXISTS "patient_status_summary_runs_patient_created_idx"
  ON "patient_status_summary_runs" ("patient_id", "created_at");

CREATE INDEX IF NOT EXISTS "patient_status_summary_runs_conversation_id_idx"
  ON "patient_status_summary_runs" ("conversation_id");
