-- MedComm Dashboard Enhancement Migration
-- Adds weight tracking, medication adherence, pending items, and risk scoring

-- Create new enums
CREATE TYPE "public"."risk_score" AS ENUM('red', 'yellow', 'green');--> statement-breakpoint
CREATE TYPE "public"."weight_source" AS ENUM('patient', 'ai', 'nurse');--> statement-breakpoint
CREATE TYPE "public"."pending_item_type" AS ENUM('lab', 'appointment', 'medication_refill', 'follow_up_call');--> statement-breakpoint
CREATE TYPE "public"."pending_item_status" AS ENUM('pending', 'completed', 'overdue');--> statement-breakpoint

-- Extend patients table with MedComm fields
ALTER TABLE "patients" ADD COLUMN "discharge_date" timestamp;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "baseline_weight_lbs" numeric(5,1);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "risk_score" "risk_score";--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "mrn" varchar(20);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "case_context" text;--> statement-breakpoint

-- Extend escalations table with CM Review fields
ALTER TABLE "escalations" ADD COLUMN "cm_feedback" text;--> statement-breakpoint
ALTER TABLE "escalations" ADD COLUMN "cm_reviewed_by" varchar(100);--> statement-breakpoint
ALTER TABLE "escalations" ADD COLUMN "prompt_effectiveness_rating" integer;--> statement-breakpoint

-- Create weight_logs table
CREATE TABLE IF NOT EXISTS "weight_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"weight_lbs" numeric(5,1) NOT NULL,
	"logged_at" timestamp NOT NULL,
	"source" "weight_source" DEFAULT 'patient' NOT NULL,
	"change_from_baseline" numeric(5,1),
	"change_from_previous" numeric(5,1),
	"alert_triggered" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint

-- Create medications table
CREATE TABLE IF NOT EXISTS "medications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"medication_name" varchar(100) NOT NULL,
	"dosage" varchar(50),
	"frequency" varchar(50),
	"prescribed_date" date,
	"is_active" boolean DEFAULT true,
	"last_taken_at" timestamp,
	"missed_doses_count" integer DEFAULT 0,
	"adherence_rate" numeric(5,2),
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint

-- Create pending_items table
CREATE TABLE IF NOT EXISTS "pending_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"item_type" "pending_item_type" NOT NULL,
	"description" text NOT NULL,
	"due_date" date,
	"status" "pending_item_status" DEFAULT 'pending' NOT NULL,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint

-- Add foreign key constraints
DO $$ BEGIN
 ALTER TABLE "weight_logs" ADD CONSTRAINT "weight_logs_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

DO $$ BEGIN
 ALTER TABLE "medications" ADD CONSTRAINT "medications_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

DO $$ BEGIN
 ALTER TABLE "pending_items" ADD CONSTRAINT "pending_items_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

-- Create indexes for better query performance
CREATE INDEX IF NOT EXISTS "weight_logs_patient_id_idx" ON "weight_logs" ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "weight_logs_logged_at_idx" ON "weight_logs" ("logged_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "medications_patient_id_idx" ON "medications" ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "medications_is_active_idx" ON "medications" ("is_active");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_items_patient_id_idx" ON "pending_items" ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_items_status_idx" ON "pending_items" ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_items_due_date_idx" ON "pending_items" ("due_date");--> statement-breakpoint

