-- 0120 - ED pilot readiness program (2026-10-16), shared contract migration.
-- Plan: docs/ed-pilot-2026-10-16/PLAN.md (Wave 0 contracts). One migration for
-- workstreams B, C and F so their branches never fight over the journal.
-- Symptom check (WS-E, sibling 2) takes the next number.
--
-- pending_item_type:
--   'study_wrap_up'          WS-F 6.6.10: Day 7 wrap-up task for the RA (final
--                            survey call, then the gift card link). No amount.
--   'unlisted_number_spoken' WS-B 6.2.6: Heather said a phone number that was not
--                            in that contact's numbers block.
--
-- escalations:
--   notification_skip_reason  WS-F 6.6.1 / 6.6.5: why nobody was paged on purpose
--                             ('outside_hours', 'no_ed_roster'). NULL = today's
--                             behavior. The row is still created and shown.
--   patient_destination       WS-B 6.2.5: where Heather sent the patient
--                             ('call_911', 'go_to_er', 'call_ed_follow_up_office',
--                             'call_regular_doctor'). NULL = not recorded.
--
-- study_assessment_items:     WS-C 6.3.4: the IRB 10-item block (ED_STUDY_ASSESSMENT,
--   off). One row per (patient, transcript, timepoint, domain, kind). Written only
--   by apps/api/src/lib/study-assessment/record.ts.
--
-- Additive + idempotent.

ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'study_wrap_up';
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'unlisted_number_spoken';

ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "notification_skip_reason" varchar(32);
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "patient_destination" varchar(32);

CREATE TABLE IF NOT EXISTS "study_assessment_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "organization_id" uuid,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "session_key" varchar(120) NOT NULL,
  "protocol" varchar(40) NOT NULL DEFAULT 'wcm-ed-heather-2026',
  "timepoint" varchar(8) NOT NULL,
  "domain" smallint NOT NULL,
  "kind" varchar(8) NOT NULL,
  "likert" smallint,
  "likert_na" boolean NOT NULL DEFAULT false,
  "words" text,
  "instrument_version" varchar(16) NOT NULL DEFAULT '4.0',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "study_assessment_items_item_uq"
  ON "study_assessment_items" ("patient_id", "session_key", "timepoint", "domain", "kind");
CREATE INDEX IF NOT EXISTS "study_assessment_items_patient_idx"
  ON "study_assessment_items" ("patient_id", "created_at");
