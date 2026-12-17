CREATE TABLE IF NOT EXISTS "patient_call_summaries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "summary" text NOT NULL,
  "source_transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "model" varchar(80),
  "generated_at" timestamp DEFAULT now() NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "patient_call_summaries_patient_uidx"
  ON "patient_call_summaries" ("patient_id");
