-- 0112 — SDOH code bank (FEATURE_SDOH_CODE_CAPTURE, off by default).
--
-- sdoh_capture_runs: one reasoning pass per conversation (unique transcript),
-- queued at call end / after SMS inactivity and processed by the every-minute
-- pass. Rejected candidates are kept on the run (for evaluation), never shown
-- as suggestions.
--
-- sdoh_code_captures: the bank. One row per (patient, Z-code, date of service
-- window): the verbatim patient evidence, the rule checks, and the review.
-- `status` is written only by packages/triage/src/sdoh-code-review.ts
-- (suggested -> accepted | dismissed; accepted -> retracted).
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "sdoh_capture_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "transcript_id" uuid NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "channel" varchar(20),
  -- queued | running | completed | failed | skipped
  "status" varchar(20) NOT NULL DEFAULT 'queued',
  "eligible_at" timestamp NOT NULL DEFAULT now(),
  "model" varchar(80),
  "config_version" varchar(60) NOT NULL,
  "catalog_version" varchar(60),
  "suggested_count" integer NOT NULL DEFAULT 0,
  "rejected" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "error" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "started_at" timestamp,
  "completed_at" timestamp
);

CREATE UNIQUE INDEX IF NOT EXISTS "sdoh_capture_runs_transcript_idx"
  ON "sdoh_capture_runs" ("transcript_id");
CREATE INDEX IF NOT EXISTS "sdoh_capture_runs_due_idx"
  ON "sdoh_capture_runs" ("status", "eligible_at");

CREATE TABLE IF NOT EXISTS "sdoh_code_captures" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "code" varchar(12) NOT NULL,
  "code_title" text NOT NULL,
  "domain" varchar(40) NOT NULL,
  "summary" text NOT NULL,
  "pairing_note" text,
  "catalog_version" varchar(60) NOT NULL,
  "code_set_release" varchar(20) NOT NULL,
  -- suggested | accepted | dismissed | retracted
  "status" varchar(20) NOT NULL DEFAULT 'suggested',
  "confidence" real NOT NULL,
  "rationale" text,
  "channel" varchar(20) NOT NULL,
  "date_of_service" varchar(10) NOT NULL,
  "first_transcript_id" uuid NOT NULL,
  -- [{ transcriptId, turnIndex, quote, channel, dateOfService, runId }]
  "evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- [{ id, outcome: pass|warn|fail, detail }]
  "checks" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "rule_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "reviewed_by_user_id" uuid,
  "reviewed_by_name" varchar(150),
  "reviewed_at" timestamp,
  "review_note" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "sdoh_code_captures_patient_idx"
  ON "sdoh_code_captures" ("patient_id", "code", "status");
CREATE INDEX IF NOT EXISTS "sdoh_code_captures_status_idx"
  ON "sdoh_code_captures" ("status", "created_at");
