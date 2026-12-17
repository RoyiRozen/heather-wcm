-- 0084: follow-up appointment status history (Block 20, 2026-08-18). Additive, idempotent.
CREATE TABLE IF NOT EXISTS "appointment_status_history" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid,
  "status" varchar(20) NOT NULL,
  "barrier_reason" varchar(40),
  "detail" text,
  "source" varchar(30) NOT NULL DEFAULT 'voice_tool',
  "recorded_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "appointment_status_history_patient_idx" ON "appointment_status_history" ("patient_id", "recorded_at");
