DO $$ BEGIN
 CREATE TYPE "public"."appointment_source" AS ENUM('ai_detected', 'cm_scheduled', 'patient_requested', 'protocol_generated');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."interaction_outcome" AS ENUM('completed', 'partial', 'no_answer', 'voicemail', 'refused', 'escalated');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."interaction_severity" AS ENUM('green', 'yellow', 'red');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."scheduled_appointment_status" AS ENUM('pending_approval', 'approved', 'rejected', 'confirmed', 'cancelled', 'completed', 'no_show');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_appointments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"transcript_id" uuid,
	"appointment_type" varchar(100) NOT NULL,
	"suggested_date" timestamp,
	"suggested_time" varchar(50),
	"confirmed_date" timestamp,
	"provider" varchar(150),
	"location" varchar(250),
	"reason" text,
	"patient_message" text,
	"ai_response" text,
	"patient_confirmed" boolean DEFAULT false,
	"status" "scheduled_appointment_status" DEFAULT 'pending_approval',
	"source" "appointment_source" DEFAULT 'ai_detected',
	"reviewed_at" timestamp,
	"reviewed_by" uuid,
	"reviewer_notes" text,
	"priority" varchar(20) DEFAULT 'normal',
	"reminder_sent" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "channel" varchar(10);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "outcome" varchar(30);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "attempt_number" integer DEFAULT 1;--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "missing_items" jsonb DEFAULT '[]'::jsonb;--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "severity" varchar(20);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "coverage_score" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "safety_score" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "engagement_score" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "overall_score" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "score_explanation" jsonb;--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "escalation_id" uuid;--> statement-breakpoint
ALTER TABLE "interaction_checklists" ADD COLUMN "tasks_created" jsonb DEFAULT '[]'::jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "scheduled_appointments" ADD CONSTRAINT "scheduled_appointments_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "scheduled_appointments" ADD CONSTRAINT "scheduled_appointments_transcript_id_transcripts_id_fk" FOREIGN KEY ("transcript_id") REFERENCES "public"."transcripts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "scheduled_appointments" ADD CONSTRAINT "scheduled_appointments_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "interaction_checklists" ADD CONSTRAINT "interaction_checklists_escalation_id_escalations_id_fk" FOREIGN KEY ("escalation_id") REFERENCES "public"."escalations"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
