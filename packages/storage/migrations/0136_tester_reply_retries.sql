-- 0136 - /try tester: "try a different reply" (FEATURE_TESTER_REPLY_RETRY, off by default).
--
-- After a tester call has ended, the tester picks one of Heather's lines and
-- asks for a different version (quick chips, their own words as a direction,
-- or the reply written themselves), then marks it better / about the same /
-- worse. One row per try. Nothing here is ever sent to anyone: it is feedback
-- for review (original line vs the new one). Written only by
-- apps/api/src/lib/tester/reply-retry.ts.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "tester_reply_retries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tester_session_id" uuid NOT NULL REFERENCES "tester_sessions"("id") ON DELETE CASCADE,
  "tester_call_id" uuid NOT NULL REFERENCES "tester_calls"("id") ON DELETE CASCADE,
  "turn_idx" integer NOT NULL,
  "line_kind" varchar(20) NOT NULL,
  "mode" varchar(12) NOT NULL,
  "chips" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "direction" text,
  "original_text" text NOT NULL,
  "new_text" text NOT NULL,
  "safety_flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "verdict" varchar(12),
  "verdict_reason" text,
  "model" varchar(80),
  "prompt_sha" varchar(64),
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "tester_reply_retries_call_idx"
  ON "tester_reply_retries" ("tester_call_id", "turn_idx", "created_at");
CREATE INDEX IF NOT EXISTS "tester_reply_retries_created_idx"
  ON "tester_reply_retries" ("created_at");
