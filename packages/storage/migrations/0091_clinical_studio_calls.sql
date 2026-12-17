-- 0091: Clinical Studio one-tap review calls (CS2).
--
-- Additive only:
--   1. users.reviewer_phone — the reviewer's own phone, the number Heather
--      dials for "Call me as this patient" (editable in the Studio tab).
--   2. eval_scenarios.patient_id — the scenario's dedicated linked test
--      patient (find-or-create on first tap; org = the Clinical Studio test
--      org, so nothing mixes with pilot data).
--   3. clinical_review_calls — the studio's session record: one row per tap,
--      stamping scenario_id + rubric_version + git SHA onto the launched
--      streaming session, tracking in_progress → ready (transcript landed),
--      and recording whether the hidden-truth card was revealed before/during
--      the call (so we know if recall scoring was blind).
--
-- Nothing reads any of this until FEATURE_CLINICAL_STUDIO is on.

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "reviewer_phone" varchar(20);

ALTER TABLE "eval_scenarios" ADD COLUMN IF NOT EXISTS "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS "clinical_review_calls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "scenario_id" uuid NOT NULL REFERENCES "eval_scenarios"("id") ON DELETE CASCADE,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL,
  "requested_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  -- The reviewer's number the call was placed to (E.164).
  "dialed_phone" varchar(20) NOT NULL,
  "streaming_session_id" uuid REFERENCES "streaming_sessions"("id") ON DELETE SET NULL,
  "call_sid" varchar(34),
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  -- The rubric version active when the call was placed — the version the
  -- review will be scored against.
  "rubric_version" integer NOT NULL DEFAULT 0,
  -- Deploy provenance: which build of Heather took the call.
  "git_sha" varchar(40),
  -- True once the reviewer opened the hidden-truth card for this call.
  "reveal_used" boolean NOT NULL DEFAULT false,
  -- in_progress | ready | failed
  "status" varchar(20) NOT NULL DEFAULT 'in_progress',
  "error" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "clinical_review_calls_scenario_idx"
  ON "clinical_review_calls" ("scenario_id", "created_at");

CREATE INDEX IF NOT EXISTS "clinical_review_calls_requester_idx"
  ON "clinical_review_calls" ("requested_by_user_id", "created_at");

CREATE INDEX IF NOT EXISTS "clinical_review_calls_status_idx"
  ON "clinical_review_calls" ("status", "created_at");

CREATE INDEX IF NOT EXISTS "clinical_review_calls_session_idx"
  ON "clinical_review_calls" ("streaming_session_id");
