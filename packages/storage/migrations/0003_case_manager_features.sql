-- Case Manager Features Migration
-- Adds patient name fields, phone audit trail, and call records

-- Create call_status enum
CREATE TYPE "public"."call_status" AS ENUM('queued', 'ringing', 'in-progress', 'completed', 'failed', 'busy', 'no-answer');--> statement-breakpoint

-- Extend patients table with name fields and updated_at
ALTER TABLE "patients" ADD COLUMN "first_name" varchar(100);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "last_name" varchar(100);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "updated_at" timestamp DEFAULT now();--> statement-breakpoint

-- Create phone_number_changes table (audit trail)
CREATE TABLE IF NOT EXISTS "phone_number_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"old_phone" varchar(20) NOT NULL,
	"new_phone" varchar(20) NOT NULL,
	"changed_by" varchar(100) NOT NULL,
	"reason" text,
	"changed_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint

-- Create call_records table
CREATE TABLE IF NOT EXISTS "call_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"twilio_call_sid" varchar(34) NOT NULL,
	"initiated_by" varchar(100) NOT NULL,
	"call_status" "call_status" DEFAULT 'queued' NOT NULL,
	"duration" integer,
	"transcript_id" uuid,
	"escalations_triggered" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);--> statement-breakpoint

-- Add foreign key constraints
DO $$ BEGIN
 ALTER TABLE "phone_number_changes" ADD CONSTRAINT "phone_number_changes_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

DO $$ BEGIN
 ALTER TABLE "call_records" ADD CONSTRAINT "call_records_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

DO $$ BEGIN
 ALTER TABLE "call_records" ADD CONSTRAINT "call_records_transcript_id_transcripts_id_fk" FOREIGN KEY ("transcript_id") REFERENCES "public"."transcripts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

-- Create indexes for better query performance
CREATE INDEX IF NOT EXISTS "phone_changes_patient_id_idx" ON "phone_number_changes" ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phone_changes_changed_at_idx" ON "phone_number_changes" ("changed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_records_patient_id_idx" ON "call_records" ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_records_twilio_call_sid_idx" ON "call_records" ("twilio_call_sid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_records_call_status_idx" ON "call_records" ("call_status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_records_created_at_idx" ON "call_records" ("created_at");--> statement-breakpoint

