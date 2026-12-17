-- 0079: Consumer Heather — connections, agent goals, agent actions, waitlist
--       (Consumer Heather execution plan, 2026-08-17 — Wave 0 / Commit 0.1).
--
-- Four NEW tables, no changes to any existing table. Nothing reads or writes
-- them until FEATURE_CONSUMER_AGENT is on; pilot/clinical behavior is untouched.
--
--   1. consumer_connections — one row per (patient, provider) for the
--      connectors a consumer links (gmail | google_calendar | oura | mychart).
--      OAuth / personal tokens are stored ENCRYPTED (AES-256-GCM via
--      packages/common/src/secret-box.ts, key CONNECTOR_TOKEN_ENCRYPTION_KEY);
--      the *_enc columns never hold plaintext.
--
--   2. agent_goals — a thing the consumer asked Heather to get done
--      ("book my cardiology referral"). Status is a small state machine
--      (intake → researching → options_presented → awaiting_approval →
--      executing → booked → done | stalled | cancelled). The ONLY writer of
--      `status` is packages/triage/src/consumer-goal-state.ts (allowed-edge
--      matrix + compare-and-set), mirroring escalation-verification.ts.
--
--   3. agent_actions — every step the agent takes toward a goal (email search,
--      research, crawl, call, booking, calendar event, message, approval
--      request). Irreversible actions carry needs_approval=true and cannot run
--      until approved_at is set. This table IS the autonomous-resolution audit
--      trail: "goals closed with zero user actions beyond approvals".
--
--   4. connector_waitlist — "coming soon" connector clicks (mychart,
--      apple_health, whoop, dexcom, ...) so demand is measurable.
--
-- Enum-ish fields use varchar (house precedent for the commercial-foundations
-- tables, 0044: users.role, organizations.type) so value additions never need
-- an ALTER TYPE. Allowed values are documented inline and in schema.ts.
--
-- Additive + idempotent, per migration conventions.

-- ---------------------------------------------------------------------------
-- 1. consumer_connections
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "consumer_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  -- gmail | google_calendar | oura | mychart
  "provider" varchar(30) NOT NULL,
  -- pending | connected | expired | revoked | error
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  -- Provider-side account identifier for display ("connected as r…@gmail.com").
  "external_account_id" varchar(200),
  -- Encrypted (secret-box v1 envelope). Never plaintext.
  "access_token_enc" text,
  "refresh_token_enc" text,
  "token_expires_at" timestamp,
  -- Granted scopes, e.g. ["https://www.googleapis.com/auth/gmail.readonly"].
  "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "connected_at" timestamp,
  "last_used_at" timestamp,
  "last_refreshed_at" timestamp,
  "last_error" text,
  "revoked_at" timestamp,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

-- One row per (patient, provider); reconnects update in place.
CREATE UNIQUE INDEX IF NOT EXISTS "consumer_connections_patient_provider_idx"
  ON "consumer_connections" ("patient_id", "provider");

CREATE INDEX IF NOT EXISTS "consumer_connections_status_expires_idx"
  ON "consumer_connections" ("status", "token_expires_at");

-- ---------------------------------------------------------------------------
-- 2. agent_goals
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "agent_goals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "organization_id" uuid REFERENCES "organizations"("id") ON DELETE SET NULL,
  -- book_referral_appointment (first); later kinds are additive.
  "kind" varchar(40) NOT NULL,
  -- The user's own words, e.g. "find Dr. Milaney's referral and book it".
  "goal_text" text NOT NULL,
  -- intake | researching | options_presented | awaiting_approval | executing |
  -- booked | done | stalled | cancelled  (single writer: consumer-goal-state.ts)
  "status" varchar(30) NOT NULL DEFAULT 'intake',
  "status_updated_at" timestamp NOT NULL DEFAULT now(),
  -- Where a `stalled` goal resumes to (set on the stall edge, cleared on resume).
  "resume_status" varchar(30),
  -- connection_expired | approval_expired | no_response | tool_error | ...
  "stall_reason" varchar(60),
  -- Referral options, chosen provider, offered slots, requirements, etc.
  "context" jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- approve_irreversible (default) | autopilot (higher tier, later)
  "autonomy_level" varchar(30) NOT NULL DEFAULT 'approve_irreversible',
  -- The orchestrator tick picks up non-terminal goals with next_action_at <= now.
  "next_action_at" timestamp,
  "last_run_at" timestamp,
  "run_count" integer NOT NULL DEFAULT 0,
  -- sms | web | voice
  "source_channel" varchar(20) NOT NULL DEFAULT 'sms',
  "completed_at" timestamp,
  "cancelled_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "agent_goals_patient_status_idx"
  ON "agent_goals" ("patient_id", "status");

-- The tick's hot query: due goals, oldest first.
CREATE INDEX IF NOT EXISTS "agent_goals_status_next_action_idx"
  ON "agent_goals" ("status", "next_action_at")
  WHERE "next_action_at" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "agent_goals_org_created_idx"
  ON "agent_goals" ("organization_id", "created_at");

-- ---------------------------------------------------------------------------
-- 3. agent_actions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "agent_actions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "goal_id" uuid NOT NULL REFERENCES "agent_goals"("id") ON DELETE CASCADE,
  -- Denormalized so per-patient caps and the pending-approval lookup in the
  -- SMS webhook don't need a join.
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  -- email_search | email_read | research | crawl | call | book | calendar_event |
  -- user_message | approval_request | connection_request | goal_update
  "type" varchar(40) NOT NULL,
  -- planned | pending_approval | approved | declined | executing | succeeded |
  -- failed | expired | cancelled
  "status" varchar(30) NOT NULL DEFAULT 'planned',
  "input" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "output" jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Irreversible actions (call, book, third-party send) — may not execute
  -- until approved_at is set. Enforced in the repository's markExecuting.
  "needs_approval" boolean NOT NULL DEFAULT false,
  "approval_requested_at" timestamp,
  "approval_expires_at" timestamp,
  "approved_at" timestamp,
  "declined_at" timestamp,
  -- sms | web
  "approved_via" varchar(20),
  -- Raw user reply that decided the approval ("YES", "no thanks", ...).
  "approval_response" text,
  "started_at" timestamp,
  "completed_at" timestamp,
  "error" text,
  -- Dedup key for irreversible actions (e.g. "call:<goal>:<phone>:<slotset>")
  -- so a retried tick can never place the same call twice.
  "idempotency_key" varchar(160),
  -- Call SID / calendar event id / touchpoint id / booking ref.
  "external_ref" varchar(200),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "agent_actions_goal_created_idx"
  ON "agent_actions" ("goal_id", "created_at");

-- Inbound-SMS precedence check: "does this patient have a pending approval?"
CREATE INDEX IF NOT EXISTS "agent_actions_patient_pending_idx"
  ON "agent_actions" ("patient_id", "created_at")
  WHERE "status" = 'pending_approval';

-- Approval-expiry sweep.
CREATE INDEX IF NOT EXISTS "agent_actions_status_expires_idx"
  ON "agent_actions" ("status", "approval_expires_at")
  WHERE "approval_expires_at" IS NOT NULL;

-- Per-patient daily action caps: actions created today, by patient.
CREATE INDEX IF NOT EXISTS "agent_actions_patient_created_idx"
  ON "agent_actions" ("patient_id", "created_at");

CREATE UNIQUE INDEX IF NOT EXISTS "agent_actions_idempotency_key_idx"
  ON "agent_actions" ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. connector_waitlist
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "connector_waitlist" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  -- mychart | apple_health | whoop | dexcom | ... (free-form, lower-case slug)
  "connector" varchar(40) NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "connector_waitlist_patient_connector_idx"
  ON "connector_waitlist" ("patient_id", "connector");
