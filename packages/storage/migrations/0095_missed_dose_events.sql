-- 0095 (2026-08-25): one row per missed/held dose, with the reason.
--
-- CTP #3 Block 2.3. Kay, Aug 21: "I wanna know if they missed it because they
-- need a refill, or they missed it because they forgot... if there becomes a
-- pattern of missing their meds... that question seems very benign but can be
-- very telling."
--
-- Why a new table rather than a column: adherence today is a COUNTER on
-- medications (missed_doses_count, adherence_rate), with no per-event history.
-- A counter cannot answer "3 of the last 4 calls" and cannot carry a reason or
-- a date, so Kay's pattern is uncomputable without event rows. The counter
-- stays exactly as it is; this table is additive alongside it.
--
-- missed_reason is a varchar, not an enum: the taxonomy lives in
-- packages/triage/src/missed-dose-reason.ts where it can grow without a
-- migration, and an unmapped answer is stored as 'other' with the patient's
-- words in missed_reason_note.
--
-- Additive + idempotent.
CREATE TABLE IF NOT EXISTS "missed_dose_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "medication_id" uuid REFERENCES "medications"("id") ON DELETE SET NULL,
  "medication_name" varchar(200) NOT NULL,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "missed_reason" varchar(40) NOT NULL,
  "missed_reason_note" text,
  "reported_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "missed_dose_events_patient_idx"
  ON "missed_dose_events" ("patient_id", "reported_at" DESC);
