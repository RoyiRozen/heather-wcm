-- 0055: Developer feedback loop (Protocol step 8 — Review & feedback)
--
-- 1. Comments-only conversation reviews: the four rubric ratings become
--    optional so clinicians can pin transcript comments without scoring.
-- 2. prompt_revision_proposals: clinician-proposed edits to Heather's system
--    prompt sections, reviewed/approved by the developer role. Approval never
--    auto-applies — the applied prompt stays a deliberate code change.
-- 3. dashboard_notifications: durable role-addressed pings so developers see
--    review comments and prompt proposals at next login (WS buffer is 15 min).
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE "conversation_reviews" ALTER COLUMN "safety_rating" DROP NOT NULL;
ALTER TABLE "conversation_reviews" ALTER COLUMN "conversation_ergonomics_rating" DROP NOT NULL;
ALTER TABLE "conversation_reviews" ALTER COLUMN "humanness_empathy_rating" DROP NOT NULL;
ALTER TABLE "conversation_reviews" ALTER COLUMN "information_gathering_response_rating" DROP NOT NULL;

CREATE TABLE IF NOT EXISTS "prompt_revision_proposals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "section_key" varchar(100) NOT NULL,
  "section_title" varchar(200),
  "current_text" text NOT NULL,
  "proposed_text" text NOT NULL,
  "rationale" text,
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  "proposer_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "proposer_name" varchar(200),
  "reviewed_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "review_note" text,
  "reviewed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "prompt_revision_proposals_status_created_idx"
  ON "prompt_revision_proposals" ("status", "created_at");
CREATE INDEX IF NOT EXISTS "prompt_revision_proposals_proposer_idx"
  ON "prompt_revision_proposals" ("proposer_user_id");

CREATE TABLE IF NOT EXISTS "dashboard_notifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "type" varchar(50) NOT NULL,
  "title" varchar(300) NOT NULL,
  "body" text,
  "link" varchar(500),
  "recipient_role" varchar(50) NOT NULL DEFAULT 'developer',
  "actor_name" varchar(200),
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "read_by_user_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "dashboard_notifications_role_created_idx"
  ON "dashboard_notifications" ("recipient_role", "created_at");
