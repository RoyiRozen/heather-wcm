DO $$ BEGIN
 CREATE TYPE "public"."appointment_status" AS ENUM('scheduled', 'confirmed', 'reschedule_needed', 'completed', 'cancelled');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."change_type" AS ENUM('added', 'removed', 'dosage_changed', 'frequency_changed', 'reconciled');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."onboarding_status" AS ENUM('not_started', 'intro_sent', 'sms_only', 'calls_enabled', 'fully_onboarded');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ai_interactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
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
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "appointments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"appointment_date" timestamp NOT NULL,
	"appointment_type" varchar(50) NOT NULL,
	"provider" varchar(100),
	"location" varchar(200),
	"status" "appointment_status" DEFAULT 'scheduled',
	"confirmation_status" varchar(50),
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "medication_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"patient_id" uuid NOT NULL,
	"medication_id" uuid,
	"change_type" "change_type" NOT NULL,
	"old_value" text,
	"new_value" text,
	"changed_by" varchar(100) NOT NULL,
	"change_reason" text,
	"changed_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "medications" ADD COLUMN "discharge_hospital" varchar(100);--> statement-breakpoint
ALTER TABLE "medications" ADD COLUMN "prescribing_physician" varchar(100);--> statement-breakpoint
ALTER TABLE "medications" ADD COLUMN "medication_class" varchar(100);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "onboarding_status" "onboarding_status" DEFAULT 'not_started';--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "trust_level" integer DEFAULT 50;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "last_reconciliation_date" timestamp;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "reconciliation_notes" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ai_interactions" ADD CONSTRAINT "ai_interactions_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "appointments" ADD CONSTRAINT "appointments_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "medication_changes" ADD CONSTRAINT "medication_changes_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "medication_changes" ADD CONSTRAINT "medication_changes_medication_id_medications_id_fk" FOREIGN KEY ("medication_id") REFERENCES "public"."medications"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
