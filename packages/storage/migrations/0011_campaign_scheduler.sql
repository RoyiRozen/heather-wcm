-- Campaign scheduler foundational tables (MVP execution stub)

CREATE TYPE "intervention_type" AS ENUM ('call', 'sms', 'email');
CREATE TYPE "patient_campaign_status" AS ENUM ('active', 'paused', 'completed', 'stopped');
CREATE TYPE "intervention_status" AS ENUM ('pending', 'completed', 'skipped', 'cancelled');

CREATE TABLE IF NOT EXISTS "campaigns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" varchar(150) NOT NULL,
  "description" text,
  "created_by" uuid REFERENCES "users"("id"),
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "campaign_steps" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL REFERENCES "campaigns"("id") ON DELETE CASCADE,
  "step_order" integer NOT NULL DEFAULT 0,
  "type" intervention_type NOT NULL,
  "delay_from_start" integer NOT NULL DEFAULT 0,
  "time_of_day" varchar(20),
  "timezone_aware" boolean NOT NULL DEFAULT false,
  "content" jsonb NOT NULL,
  "conditions" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_campaign_steps_campaign" ON "campaign_steps"("campaign_id");

CREATE TABLE IF NOT EXISTS "patient_campaigns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id"),
  "campaign_id" uuid NOT NULL REFERENCES "campaigns"("id") ON DELETE CASCADE,
  "start_date" timestamp NOT NULL,
  "status" patient_campaign_status NOT NULL DEFAULT 'active',
  "current_step_index" integer NOT NULL DEFAULT 0,
  "assigned_by" uuid REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_patient_campaigns_patient" ON "patient_campaigns"("patient_id");
CREATE INDEX IF NOT EXISTS "idx_patient_campaigns_campaign" ON "patient_campaigns"("campaign_id");

CREATE TABLE IF NOT EXISTS "scheduled_interventions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_campaign_id" uuid NOT NULL REFERENCES "patient_campaigns"("id") ON DELETE CASCADE,
  "step_id" uuid REFERENCES "campaign_steps"("id") ON DELETE SET NULL,
  "type" intervention_type NOT NULL,
  "scheduled_at" timestamp NOT NULL,
  "status" intervention_status NOT NULL DEFAULT 'pending',
  "content" jsonb NOT NULL,
  "conditions" jsonb,
  "executed_at" timestamp,
  "result" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_scheduled_interventions_campaign" ON "scheduled_interventions"("patient_campaign_id");
CREATE INDEX IF NOT EXISTS "idx_scheduled_interventions_due" ON "scheduled_interventions"("scheduled_at", "status");
