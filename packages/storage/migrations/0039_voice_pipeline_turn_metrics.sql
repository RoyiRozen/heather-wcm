-- 0039_voice_pipeline_turn_metrics.sql — voice-pipeline A/B tagging
-- Idempotent: safe to re-run. Adds a per-turn tag identifying which voice
-- pipeline produced the turn ('realtime' = OpenAI speech-to-speech, 'tts' =
-- STT -> LLM -> Cartesia) so latency can be compared across pipelines directly.

ALTER TABLE "turn_metrics" ADD COLUMN IF NOT EXISTS "voice_pipeline" varchar(16);

-- Existing rows pre-date the A/B and were all produced by the realtime path.
UPDATE "turn_metrics" SET "voice_pipeline" = 'realtime' WHERE "voice_pipeline" IS NULL;

-- Index the tag so the A/B rollups (GROUP BY voice_pipeline) stay cheap as the
-- table grows across pilots.
CREATE INDEX IF NOT EXISTS "idx_turn_metrics_voice_pipeline"
  ON "turn_metrics" ("voice_pipeline");
