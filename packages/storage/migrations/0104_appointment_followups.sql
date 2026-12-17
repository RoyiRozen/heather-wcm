-- 0104 — Appointment follow-up loop (FEATURE_APPOINTMENT_FOLLOWUP, off by default).
--
-- One row per tracked appointment: the confirmation text, the day-before and
-- morning-of reminders, the "did you make it?" check and the outcome, so the
-- care team can see the loop close on the dashboard. `state` is written only by
-- packages/triage/src/appointment-followup.ts. The *_handled_at columns are
-- per-step claims (sent OR skipped) so concurrent sweeps never double-text.
--
-- Numbered 0104: 0103 is taken by feat/jev-second-reader.
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "appointment_followups" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  -- scheduled_appointment | appointment
  "source_type" varchar(30) NOT NULL,
  "source_id" uuid NOT NULL,
  "appointment_at" timestamp NOT NULL,
  "label" text NOT NULL,
  "provider" varchar(150),
  "location" varchar(250),
  "time_zone" varchar(50) NOT NULL DEFAULT 'America/New_York',
  -- upcoming | attendance_due | attended | missed | unconfirmed | cancelled
  "state" varchar(30) NOT NULL DEFAULT 'upcoming',
  "confirmation_handled_at" timestamp,
  "day_before_handled_at" timestamp,
  "morning_of_handled_at" timestamp,
  "attendance_check_handled_at" timestamp,
  "attendance_call_handled_at" timestamp,
  -- patient_sms | patient_call | care_team
  "outcome_source" varchar(30),
  "outcome_reason" varchar(40),
  "outcome_detail" text,
  "closed_at" timestamp,
  "closed_by" varchar(80),
  -- The one care-team pending item this loop may raise.
  "pending_item_id" uuid,
  "events" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "appointment_followups_source_idx"
  ON "appointment_followups" ("source_type", "source_id");
CREATE INDEX IF NOT EXISTS "appointment_followups_state_idx"
  ON "appointment_followups" ("state", "appointment_at");
CREATE INDEX IF NOT EXISTS "appointment_followups_patient_idx"
  ON "appointment_followups" ("patient_id", "appointment_at");
