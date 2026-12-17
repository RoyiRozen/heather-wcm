-- 0135 - what steered Heather on a call (FEATURE_CALL_THINKING, off by default).
--
-- One row per moment that shaped what Heather said: the prompt she started with
-- and every later change to it (full text stored once per distinct prompt per
-- call), each tool she ran with its answer, each nudge the system gave her,
-- and a marker per line she said (sha256 of the line, never the words) so the
-- transcript view can place each moment before the line it led to.
-- Written only by apps/api/src/lib/call-thinking/recorder.ts. No foreign keys
-- on purpose: an insert here must never fail or block because of another table.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "call_thinking_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "session_id" varchar(120) NOT NULL,
  "transcript_id" uuid,
  "patient_id" uuid,
  "channel" varchar(8) NOT NULL,
  "seq" integer NOT NULL,
  "at" timestamp NOT NULL,
  "kind" varchar(12) NOT NULL,
  "trigger" varchar(80),
  "prompt_sha" varchar(64),
  "body" text,
  "detail" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "call_thinking_events_session_seq_uidx"
  ON "call_thinking_events" ("session_id", "seq");
CREATE INDEX IF NOT EXISTS "call_thinking_events_transcript_idx"
  ON "call_thinking_events" ("transcript_id", "seq");
