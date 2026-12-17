-- Pilot study instrumentation (P0-5 rubric, P0-7 SLA re-page, P0-8 after-hours, P0-10 version tagging)
-- Additive + idempotent, per migration conventions.

-- P0-8: flag escalations created outside clinical coverage hours (next-business-day queue)
ALTER TABLE "escalations" ADD COLUMN IF NOT EXISTS "after_hours" boolean NOT NULL DEFAULT false;

-- P0-7: one-shot re-page bookkeeping for unacknowledged Priority-1 escalations
ALTER TABLE "escalations" ADD COLUMN IF NOT EXISTS "repaged_at" timestamp;

-- P0-10: version-tag every session so before/after analyses and change control are possible
ALTER TABLE "transcripts" ADD COLUMN IF NOT EXISTS "config_version" varchar(100);
ALTER TABLE "transcripts" ADD COLUMN IF NOT EXISTS "git_sha" varchar(40);

-- P0-5: two-reviewer Likert transcript review rubric (protocol Aim 1 / H2, six domains)
CREATE TABLE IF NOT EXISTS "transcript_reviews" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE CASCADE,
  "reviewer_user_id" uuid NOT NULL REFERENCES "users"("id"),
  -- Six protocol-defined domains, each rated 1-5 (Likert)
  "clinical_relevance" integer NOT NULL,
  "communication_style" integer NOT NULL,
  "completeness" integer NOT NULL,
  "barrier_identification" integer NOT NULL,
  "escalation_appropriateness" integer NOT NULL,
  "missed_unnecessary_escalation" integer NOT NULL,
  -- Overall single-item rating used for the H2 "highly appropriate/excellent" threshold (>=4)
  "overall" integer NOT NULL,
  "comment" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "transcript_reviews_transcript_reviewer_unique"
  ON "transcript_reviews" ("transcript_id", "reviewer_user_id");

CREATE INDEX IF NOT EXISTS "transcript_reviews_transcript_id_idx"
  ON "transcript_reviews" ("transcript_id");

CREATE INDEX IF NOT EXISTS "transcript_reviews_reviewer_idx"
  ON "transcript_reviews" ("reviewer_user_id");
