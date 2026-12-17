-- 0078: Disposition routing, site care map, and resolution-tracking spine
--       (Laura's units build, 2026-08-16 — Wave 1).
--
-- Three additive pieces, none of which changes any existing behavior:
--
--   1. pending_items gains resolution-tracking columns (who owns the loop, was
--      it verified, how, by whom, where it came from) plus four new item types
--      the agent can own end-to-end. Defaults ARE the honest historical
--      baseline: every pre-existing item was a care-team task raised on a call
--      and closed by a human without a verification step.
--
--   2. care_settings — the site care map: the destinations an escalation can be
--      routed to WITHIN its severity band (same-day PCP, house visit, clinic,
--      SNF eval, ED, 911). Pure configuration; nothing reads it until
--      FEATURE_DISPOSITION_ROUTING is on.
--
--   3. escalations gains disposition + verification columns: the recommended
--      destination (kept even when overridden — the divergence is training
--      data), the care team's actual choice, what happened, and the
--      verification-loop state ('none' is the default and the only state
--      reachable while FEATURE_VERIFICATION_CALLBACK is off).
--
-- Severity/zone logic (escalation-zones.ts) and clinical criteria
-- (escalation-prompts.ts) are untouched — these columns sit BESIDE the zone,
-- never in front of it.
--
-- Additive + idempotent, per migration conventions. New enum VALUES on an
-- existing type (pending_item_type) are not used in this transaction, so
-- PG ≥12 allows ADD VALUE inside it; new TYPES may be used immediately.

-- ---------------------------------------------------------------------------
-- 1a. Enum extension: pending_item_type
-- ---------------------------------------------------------------------------
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'med_reconciliation';
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'prior_auth';
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'referral';
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'prescription_fill';

-- ---------------------------------------------------------------------------
-- 1b. New enum types
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE "public"."resolution_owner" AS ENUM('agent', 'care_team', 'patient');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."pending_item_source" AS ENUM('call', 'record_sweep', 'inbound');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."care_setting_type" AS ENUM('pcp_same_day', 'house_visit', 'clinic', 'snf_eval', 'ed', 'er_911');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."care_setting_channel" AS ENUM('phone', 'sms', 'dashboard', 'page');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."disposition_outcome" AS ENUM('seen_same_day', 'treat_and_release', 'admitted', 'no_show', 'resolved_no_visit', 'pending');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."escalation_verification_state" AS ENUM('none', 'action_window', 'confirmation_due', 'confirmed', 'exception');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 1c. pending_items: resolution tracking
-- ---------------------------------------------------------------------------
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "resolution_owner" "resolution_owner" NOT NULL DEFAULT 'care_team';
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "requires_patient_action" boolean NOT NULL DEFAULT true;
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "resolution_attempts" jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp;
-- callback | record_reread | care_team_confirm
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "verification_method" varchar(40);
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "closed_by" varchar(80);
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "source" "pending_item_source" NOT NULL DEFAULT 'call';
-- Links a verification exception (or any loop raised for an escalation) back
-- to its escalation so `confirmed` can stamp verified_at on the right items.
ALTER TABLE "pending_items"
  ADD COLUMN IF NOT EXISTS "escalation_id" uuid;

DO $$ BEGIN
  ALTER TABLE "pending_items"
    ADD CONSTRAINT "pending_items_escalation_id_fk"
    FOREIGN KEY ("escalation_id") REFERENCES "escalations"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "pending_items_escalation_id_idx"
  ON "pending_items" ("escalation_id")
  WHERE "escalation_id" IS NOT NULL;

-- Metric queries: closed items in a period, split by owner/verification.
CREATE INDEX IF NOT EXISTS "pending_items_status_completed_at_idx"
  ON "pending_items" ("status", "completed_at");

-- ---------------------------------------------------------------------------
-- 1d. care_settings — the site care map
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "care_settings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "setting_type" "care_setting_type" NOT NULL,
  -- The site's own name for it, e.g. "Dr. Osei same-day slots".
  "label" varchar(120),
  "contact_name" varchar(120),
  "contact_channel" "care_setting_channel",
  -- Phone number / target id, depending on channel.
  "contact_value" varchar(200),
  -- {tz: "America/New_York", dow: {"1": [8, 17], ...}} — empty = always.
  "availability_hours" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "criteria_notes" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "care_settings_org_active_idx"
  ON "care_settings" ("organization_id", "is_active");

-- ---------------------------------------------------------------------------
-- 1e. escalations: disposition + verification
-- ---------------------------------------------------------------------------
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "recommended_disposition" "care_setting_type";
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "recommended_disposition_rationale" text;
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "recommended_care_setting_id" uuid;
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "actual_disposition" "care_setting_type";
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "actual_care_setting_id" uuid;
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "disposition_outcome" "disposition_outcome" NOT NULL DEFAULT 'pending';
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "disposition_confirmed_at" timestamp;
-- callback | care_team | record
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "disposition_confirmed_via" varchar(40);
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "disposition_set_at" timestamp;
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "disposition_set_by_user_id" uuid;
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "verification_state" "escalation_verification_state" NOT NULL DEFAULT 'none';
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "verification_state_updated_at" timestamp;
-- [{at, kind, outcome, note}] — the attempt log attached to an exception.
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "verification_attempts" jsonb NOT NULL DEFAULT '[]'::jsonb;

DO $$ BEGIN
  ALTER TABLE "escalations"
    ADD CONSTRAINT "escalations_recommended_care_setting_id_fk"
    FOREIGN KEY ("recommended_care_setting_id") REFERENCES "care_settings"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "escalations"
    ADD CONSTRAINT "escalations_actual_care_setting_id_fk"
    FOREIGN KEY ("actual_care_setting_id") REFERENCES "care_settings"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "escalations"
    ADD CONSTRAINT "escalations_disposition_set_by_user_id_fk"
    FOREIGN KEY ("disposition_set_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- The verification sweep's hot query: rows in a non-terminal state, oldest
-- transition first.
CREATE INDEX IF NOT EXISTS "escalations_verification_state_idx"
  ON "escalations" ("verification_state", "verification_state_updated_at");
