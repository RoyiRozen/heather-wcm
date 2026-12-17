-- Motivation profile storage

CREATE TABLE IF NOT EXISTS "motivation_profiles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id"),
  "values" text[],
  "health_goals" text[],
  "barriers" jsonb,
  "importance_score" integer,
  "confidence_score" integer,
  "preferred_support_style" varchar(255),
  "status" varchar(50) NOT NULL DEFAULT 'not_started',
  "last_updated" timestamp DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_motivation_profiles_patient" ON "motivation_profiles"("patient_id");
