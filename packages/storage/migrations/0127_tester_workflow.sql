-- 0127 - Tester workflow (FEATURE_TESTER_WORKFLOW, 2026-11-22).
--
-- A public, no-login page where a tester plays one synthetic ED chest pain
-- patient through two Heather calls (the in-ED teach-back, then the at-home
-- check-in) and gives feedback after each.
--
--   tester_sessions  one row per tester: who they are, the synthetic patient
--                    they play, where they are in the flow, their final answers.
--   tester_calls     one row per call attempt: which step, the streaming
--                    session and transcript, and the feedback for that call.
--
-- The feedback columns reuse the Clinical Studio label shapes (verdicts by
-- rubric dimension, turn annotations, overall 1-5, "what I would have said")
-- so one export can produce the same JSONL line the judge pipeline reads.
-- Tester feedback is deliberately NOT written into clinical_labels: public
-- input never joins the TRAIN / HELDOUT sets without a person choosing to.
--
-- Additive and idempotent. One writer: apps/api/src/lib/tester/state.ts.

CREATE TABLE IF NOT EXISTS tester_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name varchar(80) NOT NULL,
  last_name varchar(80),
  phone varchar(20) NOT NULL,
  role varchar(40) NOT NULL DEFAULT 'other',
  email varchar(200),
  invite_code varchar(64),
  case_key varchar(40) NOT NULL DEFAULT 'chest_pain_v2',
  patient_id uuid REFERENCES patients(id) ON DELETE SET NULL,
  patient_protocol_id uuid,
  stage varchar(24) NOT NULL DEFAULT 'case',
  consent_version varchar(40) NOT NULL,
  consented_at timestamp NOT NULL DEFAULT now(),
  visitor_hash varchar(64),
  final_feedback jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 0,
  completed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tester_sessions_phone_idx ON tester_sessions (phone, created_at);
CREATE INDEX IF NOT EXISTS tester_sessions_created_idx ON tester_sessions (created_at);
CREATE INDEX IF NOT EXISTS tester_sessions_patient_idx ON tester_sessions (patient_id);

CREATE TABLE IF NOT EXISTS tester_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tester_session_id uuid NOT NULL REFERENCES tester_sessions(id) ON DELETE CASCADE,
  step varchar(20) NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  patient_id uuid REFERENCES patients(id) ON DELETE SET NULL,
  scheduled_touchpoint_id uuid,
  streaming_session_id uuid REFERENCES streaming_sessions(id) ON DELETE SET NULL,
  call_sid varchar(34),
  transcript_id uuid REFERENCES transcripts(id) ON DELETE SET NULL,
  status varchar(20) NOT NULL DEFAULT 'in_progress',
  error text,
  git_sha varchar(40),
  rubric_version integer NOT NULL DEFAULT 0,
  answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  verdicts jsonb NOT NULL DEFAULT '{}'::jsonb,
  overall integer,
  turn_annotations jsonb NOT NULL DEFAULT '[]'::jsonb,
  would_have_said_text text,
  feedback_status varchar(12) NOT NULL DEFAULT 'none',
  feedback_completed_at timestamp,
  version integer NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tester_calls_session_idx ON tester_calls (tester_session_id, step, created_at);
CREATE INDEX IF NOT EXISTS tester_calls_streaming_idx ON tester_calls (streaming_session_id);
CREATE INDEX IF NOT EXISTS tester_calls_status_idx ON tester_calls (status, created_at);
