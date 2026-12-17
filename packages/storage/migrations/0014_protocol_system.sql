-- Protocol System: Templates, Touchpoints, Patient Assignments, and Interaction Checklists

-- Protocol template types enum
CREATE TYPE "protocol_type" AS ENUM ('preset', 'custom');

-- Caregiver communication mode enum
CREATE TYPE "caregiver_mode" AS ENUM ('cc_only', 'separate_thread', 'proxy_reply');

-- Protocol status enum
CREATE TYPE "protocol_status" AS ENUM ('active', 'paused', 'completed', 'cancelled');

-- Touchpoint channel enum
CREATE TYPE "touchpoint_channel" AS ENUM ('call', 'sms');

-- Time of day enum for touchpoints
CREATE TYPE "time_of_day" AS ENUM ('morning', 'afternoon', 'evening');

-- Protocol Templates Table (presets + custom protocols)
CREATE TABLE IF NOT EXISTS "protocol_templates" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" varchar(150) NOT NULL,
  "description" text,
  "type" protocol_type NOT NULL DEFAULT 'custom',
  "preset_key" varchar(50), -- '48h' | '2week' | '1month' | null for custom
  "default_language" language NOT NULL DEFAULT 'en',
  "caregiver_mode" caregiver_mode,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by" uuid REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_protocol_templates_type" ON "protocol_templates"("type");
CREATE INDEX IF NOT EXISTS "idx_protocol_templates_preset_key" ON "protocol_templates"("preset_key");
CREATE INDEX IF NOT EXISTS "idx_protocol_templates_active" ON "protocol_templates"("is_active");

-- Protocol Touchpoints Table (individual touchpoints within a protocol timeline)
CREATE TABLE IF NOT EXISTS "protocol_touchpoints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "template_id" uuid NOT NULL REFERENCES "protocol_templates"("id") ON DELETE CASCADE,
  "day_offset" integer NOT NULL, -- days from protocol start (0 = start day)
  "time_of_day" time_of_day DEFAULT 'morning',
  "channel" touchpoint_channel NOT NULL,
  "purpose" varchar(100) NOT NULL, -- e.g., 'weight_check', 'visit_confirmation'
  "checklist_items" jsonb NOT NULL DEFAULT '[]', -- Array of {key, label, required}
  "message_template" text, -- Optional message template for SMS
  "prompt_override" text, -- Optional custom prompt additions for calls
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_protocol_touchpoints_template" ON "protocol_touchpoints"("template_id");
CREATE INDEX IF NOT EXISTS "idx_protocol_touchpoints_day" ON "protocol_touchpoints"("day_offset");

-- Patient Protocols Table (patient enrolled in a protocol)
CREATE TABLE IF NOT EXISTS "patient_protocols" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id"),
  "template_id" uuid NOT NULL REFERENCES "protocol_templates"("id"),
  "start_date" timestamp NOT NULL, -- Usually discharge date
  "status" protocol_status NOT NULL DEFAULT 'active',
  "language" language NOT NULL DEFAULT 'en',
  "caregiver_phone" varchar(20),
  "caregiver_name" varchar(100),
  "caregiver_mode" caregiver_mode,
  "assigned_by" uuid REFERENCES "users"("id"),
  "completed_at" timestamp,
  "cancelled_at" timestamp,
  "cancellation_reason" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_patient_protocols_patient" ON "patient_protocols"("patient_id");
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_template" ON "patient_protocols"("template_id");
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_status" ON "patient_protocols"("status");
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_start_date" ON "patient_protocols"("start_date");

-- Scheduled Protocol Touchpoints Table (materialized touchpoints for execution)
CREATE TABLE IF NOT EXISTS "scheduled_protocol_touchpoints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_protocol_id" uuid NOT NULL REFERENCES "patient_protocols"("id") ON DELETE CASCADE,
  "touchpoint_id" uuid NOT NULL REFERENCES "protocol_touchpoints"("id") ON DELETE CASCADE,
  "scheduled_at" timestamp NOT NULL,
  "executed_at" timestamp,
  "status" intervention_status NOT NULL DEFAULT 'pending', -- reuse from 0011
  "result" jsonb, -- outcome data
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_scheduled_touchpoints_protocol" ON "scheduled_protocol_touchpoints"("patient_protocol_id");
CREATE INDEX IF NOT EXISTS "idx_scheduled_touchpoints_due" ON "scheduled_protocol_touchpoints"("scheduled_at", "status");

-- Interaction Checklists Table (vertical completion tracking per interaction)
CREATE TABLE IF NOT EXISTS "interaction_checklists" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_protocol_id" uuid REFERENCES "patient_protocols"("id") ON DELETE SET NULL,
  "scheduled_touchpoint_id" uuid REFERENCES "scheduled_protocol_touchpoints"("id") ON DELETE SET NULL,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "call_record_id" uuid REFERENCES "call_records"("id") ON DELETE SET NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id"),
  "expected_items" jsonb NOT NULL DEFAULT '[]', -- [{key, label, required}]
  "completed_items" jsonb NOT NULL DEFAULT '[]', -- [{key, completedAt, value, source}]
  "completion_rate" decimal(5, 2), -- 0.00 - 100.00
  "started_at" timestamp NOT NULL DEFAULT now(),
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_protocol" ON "interaction_checklists"("patient_protocol_id");
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_transcript" ON "interaction_checklists"("transcript_id");
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_patient" ON "interaction_checklists"("patient_id");
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_call" ON "interaction_checklists"("call_record_id");

