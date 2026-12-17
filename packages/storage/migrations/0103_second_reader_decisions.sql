-- 0103 (2026-09-19): Jev second reader decisions.
--
-- The second reader (TypeSafe System One, SECOND_READER_MODE, default off) is
-- an independent reader of every patient turn and every Heather turn. It
-- writes one row per turn it looked at, shadow mode included, so its opinion
-- can be measured against what Heather, the listener, the regex fallback and
-- the post-call audit actually did.
--
-- No turn text is stored here: `turn_hash` is a sha256, `answers` holds
-- probabilities only. The text already lives on the transcript/message row.
--
-- Additive + idempotent. Nothing reads or writes this table while the mode
-- is off.

CREATE TABLE IF NOT EXISTS "second_reader_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "conversation_id" varchar(100),
  "channel" varchar(10) NOT NULL,
  "turn_role" varchar(10) NOT NULL,
  "turn_hash" varchar(64) NOT NULL,
  "language" varchar(5),
  "mode" varchar(10) NOT NULL,
  "status" varchar(20) NOT NULL,
  "model" varchar(40),
  "config_version" varchar(40) NOT NULL,
  "latency_ms" integer,
  "input_tokens" integer,
  "answers" jsonb,
  "decision" jsonb NOT NULL,
  "primary_outcome" jsonb,
  "escalation_id" uuid REFERENCES "escalations"("id") ON DELETE SET NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "second_reader_decisions_patient_created_idx"
  ON "second_reader_decisions" ("patient_id", "created_at");

CREATE INDEX IF NOT EXISTS "second_reader_decisions_transcript_idx"
  ON "second_reader_decisions" ("transcript_id");
