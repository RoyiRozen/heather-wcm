-- ALTER TYPE "pending_item_type" ADD VALUE 'reschedule';--> statement-breakpoint
-- ALTER TYPE "pending_item_type" ADD VALUE 'call_pcp';--> statement-breakpoint
-- ALTER TYPE "pending_item_type" ADD VALUE 'call_labs';--> statement-breakpoint
-- ALTER TYPE "pending_item_type" ADD VALUE 'assign_protocol';--> statement-breakpoint
-- ALTER TYPE "professional_role" ADD VALUE 'technical_team';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "escalation_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"interaction_checklist_id" uuid,
	"patient_id" uuid NOT NULL,
	"recipient_type" varchar(30) NOT NULL,
	"recipient_name" varchar(150),
	"recipient_contact" varchar(150),
	"message" text,
	"sent_at" timestamp,
	"status" varchar(30) DEFAULT 'pending' NOT NULL,
	"twilio_sid" varchar(34),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "system_settings" (
	"key" varchar(100) PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp DEFAULT now(),
	"updated_by" uuid
);
--> statement-breakpoint
ALTER TABLE "patients" DROP CONSTRAINT "patients_phone_unique";--> statement-breakpoint
-- ALTER TABLE "interaction_checklists" ADD COLUMN "care_management_note" text;--> statement-breakpoint
ALTER TABLE "pending_items" ADD COLUMN "interaction_checklist_id" uuid;--> statement-breakpoint
ALTER TABLE "transcripts" ADD COLUMN "channel" varchar(10);--> statement-breakpoint
-- ALTER TABLE "users" ADD COLUMN "terms_accepted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- ALTER TABLE "users" ADD COLUMN "terms_accepted_at" timestamp;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "escalation_events" ADD CONSTRAINT "escalation_events_interaction_checklist_id_interaction_checklists_id_fk" FOREIGN KEY ("interaction_checklist_id") REFERENCES "public"."interaction_checklists"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "escalation_events" ADD CONSTRAINT "escalation_events_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "escalations_patient_id_idx" ON "escalations" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "escalations_status_idx" ON "escalations" USING btree ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "escalations_created_at_idx" ON "escalations" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "interaction_checklists_patient_id_idx" ON "interaction_checklists" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "interaction_checklists_transcript_id_idx" ON "interaction_checklists" USING btree ("transcript_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "interaction_checklists_created_at_idx" ON "interaction_checklists" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "interaction_checklists_overall_score_idx" ON "interaction_checklists" USING btree ("overall_score");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phone_idx" ON "patients" USING btree ("phone");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mrn_idx" ON "patients" USING btree ("mrn");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "transcripts_patient_id_idx" ON "transcripts" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "transcripts_conversation_id_idx" ON "transcripts" USING btree ("conversation_id");