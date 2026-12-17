-- Patient memory timeline storage

CREATE TYPE "memory_source" AS ENUM ('patient', 'ai', 'clinician', 'device');

CREATE TABLE IF NOT EXISTS "patient_memories" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id"),
  "attribute" varchar(120) NOT NULL,
  "value" jsonb NOT NULL,
  "note" text,
  "source" memory_source NOT NULL DEFAULT 'patient',
  "observed_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_patient_memories_patient" ON "patient_memories"("patient_id");
CREATE INDEX IF NOT EXISTS "idx_patient_memories_attribute" ON "patient_memories"("patient_id", "attribute", "observed_at" DESC);

