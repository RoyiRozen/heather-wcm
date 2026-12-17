-- Disease Continuum Tracking Migration
-- Adds disease phase tracking to patient table

-- Create disease_phase enum
CREATE TYPE "public"."disease_phase" AS ENUM('post-acute-followup', 'active-disease', 'preventive-wellness', 'unknown');--> statement-breakpoint

-- Extend patients table with disease phase fields
ALTER TABLE "patients" ADD COLUMN "disease_phase" "disease_phase" DEFAULT 'unknown';--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "disease_phase_since" timestamp;--> statement-breakpoint

-- Create index for disease phase queries
CREATE INDEX IF NOT EXISTS "patients_disease_phase_idx" ON "patients" ("disease_phase");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patients_disease_phase_since_idx" ON "patients" ("disease_phase_since");--> statement-breakpoint

