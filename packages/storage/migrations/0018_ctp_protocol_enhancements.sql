-- CTP Protocol System Enhancements
-- Adds minute-level offsets, conditional sequencing, touchpoint outcomes, escalation rules, and SMS gating

-- ============================================================================
-- 1. Minute-Level Offsets for Touchpoints
-- ============================================================================
-- Add minute_offset to enable scheduling like "25 minutes after start"
ALTER TABLE "protocol_touchpoints" ADD COLUMN IF NOT EXISTS "minute_offset" integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN "protocol_touchpoints"."minute_offset" IS 'Minutes from start of day (combined with day_offset for precise scheduling)';

-- ============================================================================
-- 2. Conditional Sequencing (Dependency Branching)
-- ============================================================================
-- Add dependency tracking to touchpoints
ALTER TABLE "protocol_touchpoints" ADD COLUMN IF NOT EXISTS "depends_on_touchpoint_id" uuid REFERENCES "protocol_touchpoints"("id") ON DELETE SET NULL;
ALTER TABLE "protocol_touchpoints" ADD COLUMN IF NOT EXISTS "run_if_outcomes" jsonb NOT NULL DEFAULT '[]';

COMMENT ON COLUMN "protocol_touchpoints"."depends_on_touchpoint_id" IS 'Prerequisite touchpoint that must complete before this one';
COMMENT ON COLUMN "protocol_touchpoints"."run_if_outcomes" IS 'JSON array of outcomes that trigger this touchpoint, e.g. ["no_answer","busy"]';

-- Index for dependency lookups
CREATE INDEX IF NOT EXISTS "idx_protocol_touchpoints_depends_on" ON "protocol_touchpoints"("depends_on_touchpoint_id");

-- ============================================================================
-- 3. Touchpoint Outcome Enum
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'touchpoint_outcome') THEN
    CREATE TYPE touchpoint_outcome AS ENUM (
      'answered',
      'no_answer',
      'busy',
      'left_voicemail',
      'wrong_number',
      'declined',
      'scheduled',
      'callback_requested'
    );
  END IF;
END
$$;

-- ============================================================================
-- 4. Scheduled Touchpoint Outcome Tracking
-- ============================================================================
-- Add outcome and tracking columns to scheduled touchpoints
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN IF NOT EXISTS "outcome" varchar(30);
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN IF NOT EXISTS "attempt_number" integer NOT NULL DEFAULT 1;
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN IF NOT EXISTS "is_blocked" boolean NOT NULL DEFAULT false;
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN IF NOT EXISTS "blocked_reason" text;
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN IF NOT EXISTS "dependency_id" uuid REFERENCES "scheduled_protocol_touchpoints"("id") ON DELETE SET NULL;

COMMENT ON COLUMN "scheduled_protocol_touchpoints"."outcome" IS 'Result of touchpoint execution: answered, no_answer, busy, left_voicemail, etc.';
COMMENT ON COLUMN "scheduled_protocol_touchpoints"."attempt_number" IS 'Which attempt this is for reaching the patient';
COMMENT ON COLUMN "scheduled_protocol_touchpoints"."is_blocked" IS 'Whether this touchpoint is blocked pending dependency or consent';
COMMENT ON COLUMN "scheduled_protocol_touchpoints"."blocked_reason" IS 'Reason for blocking: waiting_for_dependency, sms_not_allowed, etc.';
COMMENT ON COLUMN "scheduled_protocol_touchpoints"."dependency_id" IS 'Links to the prior scheduled touchpoint this depends on';

-- Indexes for scheduled touchpoint queries
CREATE INDEX IF NOT EXISTS "idx_scheduled_touchpoints_blocked" ON "scheduled_protocol_touchpoints"("is_blocked");
CREATE INDEX IF NOT EXISTS "idx_scheduled_touchpoints_outcome" ON "scheduled_protocol_touchpoints"("outcome");
CREATE INDEX IF NOT EXISTS "idx_scheduled_touchpoints_dependency" ON "scheduled_protocol_touchpoints"("dependency_id");

-- ============================================================================
-- 5. Escalation Rules on Protocol Templates
-- ============================================================================
ALTER TABLE "protocol_templates" ADD COLUMN IF NOT EXISTS "escalation_rules" jsonb NOT NULL DEFAULT '{}';

COMMENT ON COLUMN "protocol_templates"."escalation_rules" IS 'Escalation configuration: {max_attempts, attempt_window_days, on_exhausted: {action, reason}}';

-- ============================================================================
-- 6. SMS Allowed Gating on Patient Protocols
-- ============================================================================
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "sms_allowed" boolean NOT NULL DEFAULT false;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "sms_allowed_reason" text;

COMMENT ON COLUMN "patient_protocols"."sms_allowed" IS 'Whether SMS touchpoints are allowed for this patient enrollment';
COMMENT ON COLUMN "patient_protocols"."sms_allowed_reason" IS 'Reason SMS is allowed: caregiver_approved, patient_prefers_text, referrer_approved';

-- Index for SMS filtering
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_sms_allowed" ON "patient_protocols"("sms_allowed");

-- ============================================================================
-- 7. Add referring_clinician to patient_protocols for escalation notifications
-- ============================================================================
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "referring_clinician" varchar(150);
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "referring_clinician_email" varchar(255);

COMMENT ON COLUMN "patient_protocols"."referring_clinician" IS 'Name of the referring clinician for escalation notifications';
COMMENT ON COLUMN "patient_protocols"."referring_clinician_email" IS 'Email of referring clinician for notifications';

