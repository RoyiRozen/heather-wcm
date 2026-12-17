-- 0122 - Nurse line: a nurse takes the call (FEATURE_NURSE_LIVE_CALLS, off by
-- default; built 2026-11-08).
--
-- nurse_line_patients: one row per patient whose scheduled calls go to a nurse
--   ("Nurse takes the calls" on the patient profile). No row = Heather, as today.
--
-- nurse_line_calls: one row per answered call that used the nurse line. The
--   patient hears a short intro and hold music while the organization's nurse
--   numbers ring; the first nurse to press 1 joins. No nurse in time = Heather
--   takes the call. state: ringing -> connected | heather | patient_left |
--   voicemail (compare-and-set from 'ringing' only). Ids, counts and the last
--   four digits of the nurse number that answered; never a full phone number.
--
-- Written only by apps/api/src/lib/nurse-line/runner.ts.
-- Additive + idempotent. NOTE: 0122 is also used on the unmerged
-- feat/patient-outreach-stop branch; whichever merges second renumbers.

CREATE TABLE IF NOT EXISTS "nurse_line_patients" (
  "patient_id" uuid PRIMARY KEY REFERENCES "patients"("id") ON DELETE CASCADE,
  "enabled_by_user_id" uuid,
  "enabled_at" timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "nurse_line_calls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "organization_id" uuid,
  "patient_call_sid" varchar(64) NOT NULL,
  "session_id" varchar(128),
  "state" varchar(16) NOT NULL DEFAULT 'ringing',
  "fallback_path" text,
  "nurse_call_sids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "nurses_rung" integer NOT NULL DEFAULT 0,
  "nurse_legs_ended" integer NOT NULL DEFAULT 0,
  "connected_nurse_last4" varchar(4),
  "end_reason" varchar(32),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "connected_at" timestamp,
  "ended_at" timestamp,
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "nurse_line_calls_patient_call_sid_idx"
  ON "nurse_line_calls" ("patient_call_sid");

CREATE INDEX IF NOT EXISTS "nurse_line_calls_patient_created_idx"
  ON "nurse_line_calls" ("patient_id", "created_at" DESC);
