-- 0038_pilot.sql — TCM-shadow pilot (Northwell) schema additions
-- Idempotent: safe to re-run. Net-new pilot changes only.

-- Enums --------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE "public"."condition_route" AS ENUM('hf', 'general');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE "public"."call_outcome" AS ENUM('successful_contact', 'assessment_completed', 'visit_scheduled', 'incomplete', 'unreachable');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE "public"."consent_event" AS ENUM('opt_in', 'opt_out', 'verbal_consent');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- patients: payer-split + condition routing + opt-out audit -----------------
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "payer" varchar(40);
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "primary_diagnosis" text;
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "condition_route" "condition_route" DEFAULT 'general';
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "opt_out_at" timestamp;
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "opt_out_channel" varchar(20);

-- escalations: acknowledgment latency + precision label --------------------
ALTER TABLE "escalations" ADD COLUMN IF NOT EXISTS "acknowledged_at" timestamp;
ALTER TABLE "escalations" ADD COLUMN IF NOT EXISTS "acknowledged_by_user_id" uuid;
ALTER TABLE "escalations" ADD COLUMN IF NOT EXISTS "clinically_warranted" boolean;
DO $$ BEGIN
  ALTER TABLE "escalations" ADD CONSTRAINT "escalations_acknowledged_by_user_id_users_id_fk"
    FOREIGN KEY ("acknowledged_by_user_id") REFERENCES "public"."users"("id");
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- call_outcomes: structured outcomes + shadow-billing ---------------------
CREATE TABLE IF NOT EXISTS "call_outcomes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL,
  "scheduled_touchpoint_id" uuid,
  "transcript_id" uuid,
  "outcome" "call_outcome" NOT NULL,
  "appointment_confirmed" boolean,
  "readmission_event" varchar(30),
  "open_needs_category" varchar(40),
  "satisfaction_score" integer,
  "cpt_eligible" boolean DEFAULT false NOT NULL,
  "cpt_code" varchar(10),
  "shadow_dollar_value" numeric(7, 2),
  "captured_at" timestamp DEFAULT now() NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
DO $$ BEGIN
  ALTER TABLE "call_outcomes" ADD CONSTRAINT "call_outcomes_patient_id_patients_id_fk"
    FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id");
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "call_outcomes" ADD CONSTRAINT "call_outcomes_scheduled_touchpoint_id_fk"
    FOREIGN KEY ("scheduled_touchpoint_id") REFERENCES "public"."scheduled_protocol_touchpoints"("id") ON DELETE set null;
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "call_outcomes" ADD CONSTRAINT "call_outcomes_transcript_id_transcripts_id_fk"
    FOREIGN KEY ("transcript_id") REFERENCES "public"."transcripts"("id");
EXCEPTION WHEN duplicate_object THEN null; END $$;
CREATE INDEX IF NOT EXISTS "call_outcomes_patient_id_idx" ON "call_outcomes" USING btree ("patient_id");
CREATE INDEX IF NOT EXISTS "call_outcomes_captured_at_idx" ON "call_outcomes" USING btree ("captured_at");

-- consent_audit_log: STOP / verbal opt-out / verbal consent ---------------
CREATE TABLE IF NOT EXISTS "consent_audit_log" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL,
  "transcript_id" uuid,
  "event" "consent_event" NOT NULL,
  "channel" "channel" NOT NULL,
  "reason" text,
  "consented_at" timestamp DEFAULT now() NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
DO $$ BEGIN
  ALTER TABLE "consent_audit_log" ADD CONSTRAINT "consent_audit_log_patient_id_patients_id_fk"
    FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id");
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "consent_audit_log" ADD CONSTRAINT "consent_audit_log_transcript_id_transcripts_id_fk"
    FOREIGN KEY ("transcript_id") REFERENCES "public"."transcripts"("id");
EXCEPTION WHEN duplicate_object THEN null; END $$;
CREATE INDEX IF NOT EXISTS "consent_audit_patient_id_idx" ON "consent_audit_log" USING btree ("patient_id");

-- Backfill: copy HF insurance into patients.payer where unset --------------
UPDATE "patients" p
SET "payer" = hp."insurance"
FROM "hf_patient_profiles" hp
WHERE hp."patient_id" = p."id"
  AND p."payer" IS NULL
  AND hp."insurance" IS NOT NULL;

-- Mark existing HF-profile patients as the 'hf' condition route ------------
UPDATE "patients" p
SET "condition_route" = 'hf'
FROM "hf_patient_profiles" hp
WHERE hp."patient_id" = p."id"
  AND p."condition_route" IS DISTINCT FROM 'hf';
