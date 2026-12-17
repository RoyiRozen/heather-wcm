-- 0068: Clinician input layer (product intelligence pipeline)
--
-- Clinicians capture what was right/wrong about a Test Lab call (text or
-- voice), linked to the exact run/step/transcript. A background reasoning
-- pass turns each submission into classified, prioritized, repo-aware
-- engineering proposals that a developer approves on the Product Feedback
-- board. Approval never auto-applies anything (same doctrine as
-- prompt_revision_proposals).
--
-- 1. clinician_feedback: the raw input. FKs are SET NULL, not CASCADE — the
--    Test Lab's redo/clear-history flows delete transcripts and steps, and
--    feedback must survive those resets (step_context + quoted messages are
--    denormalized for the same reason).
-- 2. feedback_triage_runs: one background reasoning pass per submission.
-- 3. product_dev_items: the proposed backlog the developer approves/rejects.
--
-- Additive + idempotent, per migration conventions.

CREATE TABLE IF NOT EXISTS "clinician_feedback" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL,
  "run_id" uuid REFERENCES "dev_protocol_review_runs"("id") ON DELETE SET NULL,
  "step_id" uuid REFERENCES "dev_protocol_review_steps"("id") ON DELETE SET NULL,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "source" varchar(30) NOT NULL DEFAULT 'test_lab',
  "input_mode" varchar(10) NOT NULL,
  "body" text,
  "audio_locator" text,
  "audio_transcription_raw" text,
  "referenced_messages" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "step_context" jsonb,
  "submitted_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "status" varchar(20) NOT NULL DEFAULT 'submitted',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "clinician_feedback_patient_created_idx" ON "clinician_feedback" ("patient_id","created_at");
CREATE INDEX IF NOT EXISTS "clinician_feedback_status_idx" ON "clinician_feedback" ("status","created_at");

CREATE TABLE IF NOT EXISTS "feedback_triage_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "feedback_id" uuid NOT NULL REFERENCES "clinician_feedback"("id") ON DELETE CASCADE,
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  "model" varchar(80),
  "raw_output" jsonb,
  "error" text,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "feedback_triage_runs_feedback_idx" ON "feedback_triage_runs" ("feedback_id","created_at");

CREATE TABLE IF NOT EXISTS "product_dev_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "triage_run_id" uuid REFERENCES "feedback_triage_runs"("id") ON DELETE SET NULL,
  "source_feedback_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "kind" varchar(20) NOT NULL,
  "severity" varchar(10) NOT NULL,
  "title" varchar(200) NOT NULL,
  "summary" text NOT NULL,
  "affected_workflow" varchar(120),
  "plan" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "conflicts" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "duplicate_of_item_id" uuid REFERENCES "product_dev_items"("id") ON DELETE SET NULL,
  "evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "priority_rank" integer,
  "status" varchar(20) NOT NULL DEFAULT 'proposed',
  "review_note" text,
  "reviewed_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "reviewed_at" timestamp,
  "exported_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "product_dev_items_status_rank_idx" ON "product_dev_items" ("status","priority_rank");
CREATE INDEX IF NOT EXISTS "product_dev_items_kind_severity_idx" ON "product_dev_items" ("kind","severity");
