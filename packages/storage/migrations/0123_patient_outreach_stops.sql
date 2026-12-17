-- 0123 — Stop all outreach for one patient (admin only, no flag).
--
-- patient_outreach_stops: one row each time an admin pressed "Stop all
--   outreach" for a patient. While a row is open (resumed_at IS NULL) nothing
--   automated may call or text that patient, or a caregiver or clinic on their
--   behalf, and nothing new may be scheduled for them. The row is written
--   FIRST so those checks hold while the cancelling runs; the cancel results
--   (ids and counts only) are filled in afterwards. "Allow outreach again"
--   closes the row; nothing that was cancelled comes back.
--   Written only by apps/api/src/lib/patient-outreach-stop.ts.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "patient_outreach_stops" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "stopped_at" timestamp NOT NULL DEFAULT now(),
  "stopped_by_user_id" uuid,
  "stopped_by_name" varchar(150),
  "reason" text,
  "cancelled_protocol_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "closed_counts" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "warnings" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "resumed_at" timestamp,
  "resumed_by_user_id" uuid,
  "resumed_by_name" varchar(150),
  "resume_reason" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

-- At most one open stop per patient: a second press finds the first.
CREATE UNIQUE INDEX IF NOT EXISTS "patient_outreach_stops_one_open_idx"
  ON "patient_outreach_stops" ("patient_id")
  WHERE "resumed_at" IS NULL;

CREATE INDEX IF NOT EXISTS "patient_outreach_stops_patient_created_idx"
  ON "patient_outreach_stops" ("patient_id", "created_at" DESC);
