DO $$ BEGIN
 CREATE TYPE "public"."touchpoint_outcome" AS ENUM('answered', 'no_answer', 'busy', 'left_voicemail', 'wrong_number', 'declined', 'scheduled', 'callback_requested');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
ALTER TABLE "patient_protocols" ADD COLUMN "sms_allowed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "patient_protocols" ADD COLUMN "sms_allowed_reason" text;--> statement-breakpoint
ALTER TABLE "patient_protocols" ADD COLUMN "referring_clinician" varchar(150);--> statement-breakpoint
ALTER TABLE "patient_protocols" ADD COLUMN "referring_clinician_email" varchar(255);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "status" varchar(50);--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "last_status_update" timestamp;--> statement-breakpoint
ALTER TABLE "protocol_templates" ADD COLUMN "escalation_rules" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "protocol_touchpoints" ADD COLUMN "minute_offset" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "protocol_touchpoints" ADD COLUMN "depends_on_touchpoint_id" uuid;--> statement-breakpoint
ALTER TABLE "protocol_touchpoints" ADD COLUMN "run_if_outcomes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN "outcome" varchar(30);--> statement-breakpoint
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN "attempt_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN "is_blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
ALTER TABLE "scheduled_protocol_touchpoints" ADD COLUMN "dependency_id" uuid;