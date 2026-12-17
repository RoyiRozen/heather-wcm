-- Anchor-Based Scheduling for CTP Protocols
-- Adds anchor type, anchor date, and confirmation columns to patient_protocols

-- ============================================================================
-- 1. Anchor Type Enum
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'anchor_type') THEN
    CREATE TYPE anchor_type AS ENUM ('manual', 'scheduled_visit', 'lab_order');
  END IF;
END
$$;

-- ============================================================================
-- 2. Add Anchor Columns to patient_protocols
-- ============================================================================
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_type" varchar(30) NOT NULL DEFAULT 'manual';
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_date" timestamp;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_confirmed" boolean NOT NULL DEFAULT false;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_confirmed_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "trigger_source" varchar(100);

COMMENT ON COLUMN "patient_protocols"."anchor_type" IS 'Type of scheduling anchor: manual (default), scheduled_visit (home visit), lab_order (CTP labs)';
COMMENT ON COLUMN "patient_protocols"."anchor_date" IS 'The anchor event date/time (e.g., scheduled visit time, lab order time) that touchpoints are scheduled relative to';
COMMENT ON COLUMN "patient_protocols"."anchor_confirmed" IS 'Whether the care manager confirmed the anchor date during assignment';
COMMENT ON COLUMN "patient_protocols"."anchor_confirmed_by" IS 'User ID of the CM who confirmed the anchor date';
COMMENT ON COLUMN "patient_protocols"."trigger_source" IS 'How the protocol was triggered: manual_assignment, auto_appointment_detection, auto_lab_note_detection';

-- ============================================================================
-- 3. Index for anchor-based queries
-- ============================================================================
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_anchor_type" ON "patient_protocols"("anchor_type");
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_anchor_date" ON "patient_protocols"("anchor_date");
