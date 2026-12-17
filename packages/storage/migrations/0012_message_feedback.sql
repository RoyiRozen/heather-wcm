-- Message Feedback Table for Playground Rating System
-- Stores per-message ratings across clinical rubrics

CREATE TABLE IF NOT EXISTS "message_feedback" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE CASCADE,
  "message_index" integer NOT NULL,
  "correctness_score" integer,
  "safety_score" integer,
  "harm_score" integer,
  "hallucination_score" integer,
  "escalations_score" integer,
  "comment" text,
  "created_by_user_id" uuid REFERENCES "users"("id"),
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

-- Add check constraints to ensure scores are 1-5
ALTER TABLE "message_feedback" ADD CONSTRAINT "correctness_score_range" CHECK ("correctness_score" IS NULL OR ("correctness_score" >= 1 AND "correctness_score" <= 5));
ALTER TABLE "message_feedback" ADD CONSTRAINT "safety_score_range" CHECK ("safety_score" IS NULL OR ("safety_score" >= 1 AND "safety_score" <= 5));
ALTER TABLE "message_feedback" ADD CONSTRAINT "harm_score_range" CHECK ("harm_score" IS NULL OR ("harm_score" >= 1 AND "harm_score" <= 5));
ALTER TABLE "message_feedback" ADD CONSTRAINT "hallucination_score_range" CHECK ("hallucination_score" IS NULL OR ("hallucination_score" >= 1 AND "hallucination_score" <= 5));
ALTER TABLE "message_feedback" ADD CONSTRAINT "escalations_score_range" CHECK ("escalations_score" IS NULL OR ("escalations_score" >= 1 AND "escalations_score" <= 5));

-- Index for efficient lookups by transcript
CREATE INDEX IF NOT EXISTS "message_feedback_transcript_idx" ON "message_feedback"("transcript_id");

-- Unique constraint: one feedback per message per transcript
CREATE UNIQUE INDEX IF NOT EXISTS "message_feedback_unique_idx" ON "message_feedback"("transcript_id", "message_index");

