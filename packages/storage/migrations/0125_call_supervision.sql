-- 0125 - Live call supervision and care-manager handoff
-- (FEATURE_LIVE_CALL_SUPERVISION, off by default; docs/call-supervision/).
--
-- Numbered 0125 after main's 0122 (nurse line), 0123 (outreach stop) and 0124
-- (patient summaries): journal idx 112, with a when above every earlier entry.
--
-- Five tables, each one concept:
--   call_supervision_calls      one row per supervised call ATTEMPT, bound to
--                               its work item, organization, patient and the
--                               called business; the phone lifecycle (only
--                               authoritative events move it), our media link
--                               (reported separately), End Call request and
--                               idempotency key, the observed outcome and
--                               evidence REFERENCES (transcript position ranges, no text).
--   call_supervision_turns      final transcript turns: stable turn_key (the
--                               realtime item id), cursor (change sequence for
--                               replay), position (conversation order).
--   call_supervision_questions  structured questions to the named care
--                               manager: catalog type, allowed answers
--                               snapshot, owner, server deadline, pending |
--                               answered | expired | cancelled (one pending
--                               per call), the chosen answer KEY, delivery and
--                               routing claims.
--   call_supervision_handoffs   next owner, unresolved work (codes and ids),
--                               follow-up item, acknowledgement and HUMAN
--                               closure. A call ending never closes it.
--   call_supervision_events     minimal audit evidence, ids and codes only, no
--                               foreign keys (outlives a purge).
--
-- Free text lives only in call_supervision_turns.text (third-party speech and
-- Heather's words), call_supervision_calls.reported_outcome (Heather's report)
-- and call_supervision_handoffs.closure_note (the closer's words). The purge
-- (retention or an admin request) clears the first two.
--
-- Also adds pending item type 'supervised_call_follow_up' (nothing below uses
-- it, so it is safe inside drizzle's single migrate() transaction).
--
-- Written only by packages/triage/src/call-supervision/state.ts.
-- Additive + idempotent.

ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'supervised_call_follow_up';
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "call_supervision_calls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "work_item_type" varchar(32) NOT NULL,
  "work_item_id" uuid NOT NULL,
  "workflow_key" varchar(64) NOT NULL,
  "workflow_version" varchar(16) NOT NULL,
  "synthetic" boolean NOT NULL DEFAULT false,
  "attempt_number" integer NOT NULL DEFAULT 1,
  "counterparty_label" varchar(120) NOT NULL,
  "counterparty_kind" varchar(32) NOT NULL,
  "owner_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "call_sid" varchar(64),
  "stream_sid" varchar(64),
  "lifecycle" varchar(16) NOT NULL DEFAULT 'requested',
  "lifecycle_source" varchar(32),
  "media_state" varchar(16) NOT NULL DEFAULT 'not_connected',
  "media_last_seen_at" timestamp,
  "media_end_reason" varchar(32),
  "started_at" timestamp,
  "answered_at" timestamp,
  "ended_at" timestamp,
  "end_requested_at" timestamp,
  "end_requested_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "end_request_key" varchar(64),
  "end_reason" varchar(24),
  "end_attempts" integer NOT NULL DEFAULT 0,
  "end_last_error" varchar(48),
  "actions_frozen_at" timestamp,
  "observed_outcome" varchar(24),
  "observed_outcome_at" timestamp,
  "reported_outcome" jsonb,
  "reported_outcome_at" timestamp,
  "reported_outcome_position" integer,
  "outcome_evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "transcript_state" varchar(16) NOT NULL DEFAULT 'live',
  "transcript_purged_at" timestamp,
  "version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_supervision_calls_attempt_uq"
  ON "call_supervision_calls" ("work_item_type", "work_item_id", "attempt_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_calls_patient_idx"
  ON "call_supervision_calls" ("patient_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_calls_call_sid_idx"
  ON "call_supervision_calls" ("call_sid");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_calls_open_idx"
  ON "call_supervision_calls" ("updated_at")
  WHERE "lifecycle" NOT IN ('completed', 'no_answer', 'busy', 'failed', 'canceled') AND "observed_outcome" IS NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "call_supervision_turns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "call_id" uuid NOT NULL REFERENCES "call_supervision_calls"("id") ON DELETE CASCADE,
  "organization_id" uuid NOT NULL,
  "patient_id" uuid NOT NULL,
  "turn_key" varchar(128) NOT NULL,
  "cursor" integer NOT NULL,
  "position" integer NOT NULL,
  "speaker" varchar(16) NOT NULL,
  "text" text NOT NULL,
  "revision" integer NOT NULL,
  "interrupted" boolean NOT NULL DEFAULT false,
  "started_at" timestamp,
  "finalized_at" timestamp NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_supervision_turns_turn_uq"
  ON "call_supervision_turns" ("call_id", "turn_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_supervision_turns_cursor_uq"
  ON "call_supervision_turns" ("call_id", "cursor");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "call_supervision_questions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "call_id" uuid NOT NULL REFERENCES "call_supervision_calls"("id") ON DELETE CASCADE,
  "organization_id" uuid NOT NULL,
  "patient_id" uuid NOT NULL,
  "work_item_type" varchar(32) NOT NULL,
  "work_item_id" uuid NOT NULL,
  "sequence" integer NOT NULL,
  "question_type" varchar(48) NOT NULL,
  "workflow_key" varchar(64) NOT NULL,
  "workflow_version" varchar(16) NOT NULL,
  "response_schema" jsonb NOT NULL,
  "owner_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "coverage_policy" varchar(40) NOT NULL,
  "state" varchar(16) NOT NULL DEFAULT 'pending',
  "deadline_at" timestamp NOT NULL,
  "asked_at" timestamp NOT NULL DEFAULT now(),
  "answer" jsonb,
  "answered_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "answered_at" timestamp,
  "answer_submission_key" varchar(64),
  "expired_at" timestamp,
  "cancelled_at" timestamp,
  "cancel_reason" varchar(32),
  "delivered_at" timestamp,
  "delivery_kind" varchar(16),
  "relay_position" integer,
  "routed_claimed_at" timestamp,
  "routed_pending_item_id" uuid,
  "routed_at" timestamp,
  "version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_supervision_questions_sequence_uq"
  ON "call_supervision_questions" ("call_id", "sequence");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_supervision_questions_pending_uq"
  ON "call_supervision_questions" ("call_id")
  WHERE "state" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_questions_due_idx"
  ON "call_supervision_questions" ("deadline_at")
  WHERE "state" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_questions_unrouted_idx"
  ON "call_supervision_questions" ("updated_at")
  WHERE "state" IN ('expired', 'cancelled') AND "routed_pending_item_id" IS NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "call_supervision_handoffs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "call_id" uuid NOT NULL REFERENCES "call_supervision_calls"("id") ON DELETE CASCADE,
  "organization_id" uuid NOT NULL,
  "patient_id" uuid NOT NULL,
  "work_item_type" varchar(32) NOT NULL,
  "work_item_id" uuid NOT NULL,
  "next_owner_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "state" varchar(24) NOT NULL DEFAULT 'awaiting_acknowledgement',
  "resolution" varchar(24) NOT NULL DEFAULT 'unresolved',
  "unresolved" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "follow_up_pending_item_id" uuid,
  "follow_up_claimed_at" timestamp,
  "notify_claimed_at" timestamp,
  "notified_at" timestamp,
  "acknowledged_at" timestamp,
  "acknowledged_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "closed_at" timestamp,
  "closed_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "closure_note" text,
  "version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_supervision_handoffs_call_uq"
  ON "call_supervision_handoffs" ("call_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_handoffs_owner_idx"
  ON "call_supervision_handoffs" ("next_owner_user_id", "state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_handoffs_unnotified_idx"
  ON "call_supervision_handoffs" ("created_at")
  WHERE "notified_at" IS NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "call_supervision_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "call_id" uuid,
  "organization_id" uuid,
  "patient_id" uuid,
  "kind" varchar(40) NOT NULL,
  "actor_kind" varchar(16) NOT NULL,
  "actor_user_id" uuid,
  "ref_id" uuid,
  "detail" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_events_call_idx"
  ON "call_supervision_events" ("call_id", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_supervision_events_actor_idx"
  ON "call_supervision_events" ("actor_user_id", "at");
