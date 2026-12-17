-- 0124 — Patient conversation summary (FEATURE_PATIENT_SUMMARY, off by default).
--
-- patient_conversation_summaries: one row per reached conversation. After a
--   call, Heather drafts a short plain-language text for the patient (what we
--   talked about, what to do next, watch out for, who to contact); code checks
--   it; in review mode a person approves it before it is sent. draft,
--   draft_text and final_text hold PHI, like messages.content. Logs carry ids
--   and codes only.
--   Written only by packages/triage/src/patient-summary/state.ts.
--
-- Additive + idempotent. Journal idx 111 (after 0122 nurse_line and 0123
-- patient_outreach_stops).

CREATE TABLE IF NOT EXISTS "patient_conversation_summaries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "organization_id" uuid,
  "transcript_id" uuid NOT NULL,
  "conversation_key" varchar(160),
  "channel" varchar(8) NOT NULL DEFAULT 'voice',
  "lane" varchar(8),
  "language" varchar(8),
  "conversation_started_at" timestamp,
  "conversation_ended_at" timestamp,
  "status" varchar(16) NOT NULL DEFAULT 'queued',
  "version" integer NOT NULL DEFAULT 1,
  "mode" varchar(8) NOT NULL DEFAULT 'review',
  "test_call" boolean NOT NULL DEFAULT false,
  "eligible_at" timestamp NOT NULL DEFAULT now(),
  "claimed_at" timestamp,
  "attempts" integer NOT NULL DEFAULT 0,
  "skip_reason" varchar(24),
  "fail_code" varchar(16),
  "superseded_by_id" uuid,
  "draft" jsonb,
  "draft_text" text,
  "check_codes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "findings" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "reading_grade" real,
  "red_flag" boolean NOT NULL DEFAULT false,
  "todo_items" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "model" varchar(64),
  "prompt_version" varchar(48),
  "copy_version" varchar(48),
  "config_version" varchar(48),
  "drafted_at" timestamp,
  "expires_at" timestamp,
  "reviewer_action" varchar(16),
  "reviewer_reason" varchar(24),
  "reviewer_note" text,
  "reviewed_by_user_id" uuid,
  "reviewed_at" timestamp,
  "final_text" text,
  "send_claimed_at" timestamp,
  "sent_at" timestamp,
  "message_id" uuid,
  "twilio_sid" varchar(34),
  "delivery_status" varchar(16),
  "delivery_updated_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

-- One summary per conversation.
CREATE UNIQUE INDEX IF NOT EXISTS "patient_conversation_summaries_transcript_uq"
  ON "patient_conversation_summaries" ("transcript_id");

-- The worker's due / to-send / expiring reads.
CREATE INDEX IF NOT EXISTS "patient_conversation_summaries_status_due_idx"
  ON "patient_conversation_summaries" ("status", "eligible_at");

CREATE INDEX IF NOT EXISTS "patient_conversation_summaries_patient_idx"
  ON "patient_conversation_summaries" ("patient_id", "created_at" DESC);

-- The review queue (org-scoped).
CREATE INDEX IF NOT EXISTS "patient_conversation_summaries_org_status_idx"
  ON "patient_conversation_summaries" ("organization_id", "status");

-- Twilio delivery callbacks look a summary up by its message SID.
CREATE INDEX IF NOT EXISTS "patient_conversation_summaries_twilio_sid_idx"
  ON "patient_conversation_summaries" ("twilio_sid");
