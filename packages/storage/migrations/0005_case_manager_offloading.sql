-- Migration to add Case Manager AI Offloading fields
-- Adds medication history, appointments, AI interactions tracking, and trust/onboarding fields

-- Create new enums
CREATE TYPE "public"."onboarding_status" AS ENUM('not_started', 'intro_sent', 'sms_only', 'calls_enabled', 'fully_onboarded');
CREATE TYPE "public"."appointment_status" AS ENUM('scheduled', 'confirmed', 'reschedule_needed', 'completed', 'cancelled');
CREATE TYPE "public"."change_type" AS ENUM('added', 'removed', 'dosage_changed', 'frequency_changed', 'reconciled');

-- Add new fields to patients table
ALTER TABLE "patients" ADD COLUMN "onboarding_status" "onboarding_status" DEFAULT 'not_started';
ALTER TABLE "patients" ADD COLUMN "trust_level" integer DEFAULT 50;
ALTER TABLE "patients" ADD COLUMN "last_reconciliation_date" timestamp;
ALTER TABLE "patients" ADD COLUMN "reconciliation_notes" text;

-- Add new fields to medications table
ALTER TABLE "medications" ADD COLUMN "discharge_hospital" varchar(100);
ALTER TABLE "medications" ADD COLUMN "prescribing_physician" varchar(100);
ALTER TABLE "medications" ADD COLUMN "medication_class" varchar(100);

-- Create medication_changes table
CREATE TABLE IF NOT EXISTS "medication_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL REFERENCES "patients"("id"),
	"medication_id" uuid REFERENCES "medications"("id"),
	"change_type" "change_type" NOT NULL,
	"old_value" text,
	"new_value" text,
	"changed_by" varchar(100) NOT NULL,
	"change_reason" text,
	"changed_at" timestamp DEFAULT now() NOT NULL
);

-- Create appointments table
CREATE TABLE IF NOT EXISTS "appointments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL REFERENCES "patients"("id"),
	"appointment_date" timestamp NOT NULL,
	"appointment_type" varchar(50) NOT NULL,
	"provider" varchar(100),
	"location" varchar(200),
	"status" "appointment_status" DEFAULT 'scheduled',
	"confirmation_status" varchar(50),
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

-- Create ai_interactions table
CREATE TABLE IF NOT EXISTS "ai_interactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL REFERENCES "patients"("id"),
	"interaction_type" varchar(50) NOT NULL,
	"channel" "channel" NOT NULL,
	"status" varchar(50) NOT NULL,
	"summary" text,
	"clinical_flags" jsonb,
	"sentiment" varchar(20),
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);


