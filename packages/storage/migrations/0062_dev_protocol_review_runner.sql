CREATE TABLE IF NOT EXISTS "dev_protocol_review_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "day_zero_at" timestamp NOT NULL,
  "current_step_order" integer NOT NULL DEFAULT 1,
  "furthest_completed_order" integer NOT NULL DEFAULT 0,
  "status" varchar(24) NOT NULL DEFAULT 'active',
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "dev_protocol_review_runs_patient_idx"
  ON "dev_protocol_review_runs" ("patient_id", "created_at");

CREATE TABLE IF NOT EXISTS "dev_protocol_review_steps" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "dev_protocol_review_runs"("id") ON DELETE CASCADE,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "step_order" integer NOT NULL,
  "kind" varchar(20) NOT NULL DEFAULT 'core',
  "status" varchar(24) NOT NULL DEFAULT 'locked',
  "protocol_day" integer NOT NULL,
  "planned_at" timestamp NOT NULL,
  "variant" varchar(80) NOT NULL,
  "label" varchar(160) NOT NULL,
  "purpose" text,
  "session_id" uuid,
  "transcript_id" uuid,
  "memory_run_id" uuid,
  "pre_snapshot" jsonb,
  "post_snapshot" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "dev_protocol_review_steps_run_order_idx" UNIQUE("run_id", "step_order")
);
