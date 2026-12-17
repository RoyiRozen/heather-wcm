-- 0115 — LLM usage events (LLM cost plan 2026-09-29, Phase 0.3).
--
-- llm_usage_events: one row per OpenAI model call (text calls, and one per
--   realtime response.done), written fire-and-forget by the API's usage sink
--   (apps/api/src/lib/llm-usage-db-sink.ts). Counts and ids only: never a
--   prompt, completion or transcript. No retention delete (unlike
--   runtime_logs), so week-over-week cost comparisons keep their history.
--   No foreign keys: a usage row must never block a delete or fail an insert.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "llm_usage_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "created_at" timestamp NOT NULL DEFAULT now(),
  -- llm-features.ts name, and the role it belongs to
  "feature" varchar(60) NOT NULL,
  "role" varchar(30) NOT NULL,
  "model" varchar(80) NOT NULL,
  "reasoning_effort" varchar(20),
  -- primary | backoffice (which API key the call billed to)
  "key_role" varchar(20) NOT NULL DEFAULT 'primary',
  -- ok | error | cancelled | incomplete
  "status" varchar(20) NOT NULL DEFAULT 'ok',
  "input_tokens" integer NOT NULL DEFAULT 0,
  "cached_input_tokens" integer NOT NULL DEFAULT 0,
  "output_tokens" integer NOT NULL DEFAULT 0,
  "reasoning_tokens" integer NOT NULL DEFAULT 0,
  "input_audio_tokens" integer NOT NULL DEFAULT 0,
  "cached_audio_tokens" integer NOT NULL DEFAULT 0,
  "output_audio_tokens" integer NOT NULL DEFAULT 0,
  "finish_reason" varchar(40),
  "empty_output" boolean NOT NULL DEFAULT false,
  "latency_ms" integer,
  "estimated_cost_usd" numeric(12, 6),
  "session_id" varchar(120),
  "transcript_id" uuid,
  "patient_id" uuid
);

CREATE INDEX IF NOT EXISTS "llm_usage_events_created_idx" ON "llm_usage_events" ("created_at");
CREATE INDEX IF NOT EXISTS "llm_usage_events_feature_created_idx" ON "llm_usage_events" ("feature", "created_at");
CREATE INDEX IF NOT EXISTS "llm_usage_events_session_idx" ON "llm_usage_events" ("session_id");
