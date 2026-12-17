-- 0102 (2026-09-14): coordinator/navigator appointment booking (FEATURE_COORDINATOR_BOOKING).
--
-- When a heart-failure patient has no follow-up on the calendar, Heather probes
-- the patient for their availability on the check-in call, then — after the
-- call — an autonomous outbound call is placed to the patient's coordinator /
-- navigator to get the appointment booked (reusing the clinic-call scheduler
-- persona). The booked slot becomes a scheduled_appointments row (calendar) and
-- the patient is texted the confirmation.
--
-- This table is the driver for that flow: one active request per patient, with
-- the captured availability, the call brief/outcome snapshots, the retry/hours
-- state, and a link to the scheduled_appointments row once booked. It is the
-- clinical analog of the consumer agent_actions clinic-call row, but keyed to a
-- patient and NOT to the consumer goal state machine (that pipeline is gated off
-- for the pilot).
--
-- patients.coordinator_phone is the standing per-patient coordinator number,
-- edited in the appointment section of the patient page; it is snapshotted into
-- coordinator_phone on each request at placement time.
--
-- Additive + idempotent. OFF by default — nothing reads these until the flag is on.

ALTER TABLE "patients"
  ADD COLUMN IF NOT EXISTS "coordinator_phone" varchar(20);

CREATE TABLE IF NOT EXISTS "coordinator_appointment_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  -- Snapshot of the coordinator number at request time.
  "coordinator_phone" varchar(20),
  -- Patient's stated availability in plain language, e.g. "weekday mornings this
  -- week and next, and Thursday afternoon".
  "availability" text,
  -- awaiting_call | calling | booked | offered | unreachable | cancelled
  "status" varchar(30) NOT NULL DEFAULT 'awaiting_call',
  "attempts" integer NOT NULL DEFAULT 0,
  -- ClinicCallBrief snapshot handed to the voice bridge.
  "brief" jsonb,
  -- ClinicCallOutcome from report_call_outcome / transcript extraction.
  "outcome" jsonb,
  "booked_slot_iso" timestamp,
  "booked_slot_label" text,
  -- The scheduled_appointments row created when the coordinator books it.
  "scheduled_appointment_id" uuid,
  "call_sid" text,
  "transcript" text,
  "last_attempt_at" timestamp,
  -- Next time the placement sweep should try (hours-clamped / retry-spaced).
  "scheduled_for" timestamp,
  -- When the patient was texted the booking confirmation.
  "notified_patient_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

-- The sweep finds due, not-yet-terminal requests; the per-patient lookups drive
-- the check-in prompt and the appointment card.
CREATE INDEX IF NOT EXISTS "coordinator_appt_req_due_idx"
  ON "coordinator_appointment_requests" ("status", "scheduled_for");
CREATE INDEX IF NOT EXISTS "coordinator_appt_req_patient_idx"
  ON "coordinator_appointment_requests" ("patient_id", "created_at");
