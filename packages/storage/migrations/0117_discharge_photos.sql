-- 0117 — Discharge photos (FEATURE_DISCHARGE_PHOTOS, off).
--
-- discharge_photo_packets: one packet per set of discharge-paper photos a
--   patient texted (or was asked for). Holds the request, the page count, the
--   facts read from the pages, the identity check, the follow-up text claim,
--   the live-call notice claim and the care team's review.
-- message_media (0108) gains the packet link, the page number and the read
--   bookkeeping (attempts, claim, quality, byte size, sha256).
-- patient_photo_view_audits: one row each time a staff member opens a photo
--   in the dashboard. Audit rows outlive the photo and the patient, so there
--   are no foreign keys.
-- pending_item_type gains 'patient_photo_review'.
-- streaming_sessions gains discharge_photos_lane (set by the voice session when
--   its photo lane turns on).
--
-- ONE WRITER of discharge_photo_packets: packages/triage/src/discharge-photos/state.ts
--
-- The facts are patient-provided, never copied into patients.case_context.
--
-- No unique index on message_media.twilio_message_sid: production may already
-- hold duplicate rows from webhook retries; retries are deduplicated in code.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS discharge_photo_packets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  organization_id uuid,
  status varchar(16) NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','collecting','reading','ready','needs_retake','held','failed','declined','expired','superseded')),
  version integer NOT NULL DEFAULT 0,
  requested_at timestamp,
  requested_channel varchar(8) CHECK (requested_channel IS NULL OR requested_channel IN ('sms','voice')),
  requested_session_id varchar(64),
  requested_transcript_id uuid,
  pending_question text,
  question_topic varchar(16),
  question_answered_at timestamp,
  first_page_at timestamp,
  last_page_at timestamp,
  page_count integer NOT NULL DEFAULT 0,
  build_count integer NOT NULL DEFAULT 0,
  build_started_at timestamp,
  last_build_outcome varchar(16),
  facts jsonb,
  facts_built_at timestamp,
  identity_check varchar(12) CHECK (identity_check IS NULL OR identity_check IN ('matched','mismatch','unknown')),
  conflicts_count integer NOT NULL DEFAULT 0,
  quality_issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_ack_at timestamp,
  followup_claimed_at timestamp,
  followup_status varchar(24),
  followup_fact_count integer,
  last_followup_text text,
  last_followup_at timestamp,
  live_notice_session_id varchar(64),
  live_notice_claimed_at timestamp,
  live_notice_spoken_at timestamp,
  care_team_item_id uuid,
  review_status varchar(12) NOT NULL DEFAULT 'unreviewed'
    CHECK (review_status IN ('unreviewed','reviewed','corrected','rejected')),
  reviewed_by_user_id uuid,
  reviewed_by_name varchar(150),
  reviewed_at timestamp,
  review_note text,
  corrected_facts jsonb,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discharge_photo_packets_patient_idx
  ON discharge_photo_packets(patient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS discharge_photo_packets_open_idx
  ON discharge_photo_packets(status, last_page_at)
  WHERE status IN ('requested','collecting','reading','needs_retake');
CREATE INDEX IF NOT EXISTS discharge_photo_packets_followup_idx
  ON discharge_photo_packets(followup_status)
  WHERE followup_status IN ('deferred_live_call','waiting');
CREATE INDEX IF NOT EXISTS discharge_photo_packets_review_idx
  ON discharge_photo_packets(organization_id, created_at DESC)
  WHERE review_status = 'unreviewed' AND status IN ('ready','held','failed');

ALTER TABLE message_media ADD COLUMN IF NOT EXISTS packet_id uuid REFERENCES discharge_photo_packets(id) ON DELETE SET NULL;
ALTER TABLE message_media ADD COLUMN IF NOT EXISTS page_number integer;
ALTER TABLE message_media ADD COLUMN IF NOT EXISTS read_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE message_media ADD COLUMN IF NOT EXISTS read_claimed_at timestamp;
ALTER TABLE message_media ADD COLUMN IF NOT EXISTS read_quality jsonb;
ALTER TABLE message_media ADD COLUMN IF NOT EXISTS byte_size integer;
ALTER TABLE message_media ADD COLUMN IF NOT EXISTS content_sha256 varchar(64);
CREATE INDEX IF NOT EXISTS message_media_sid_idx
  ON message_media(twilio_message_sid) WHERE twilio_message_sid IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_media_read_queue_idx
  ON message_media(created_at) WHERE packet_id IS NOT NULL AND extraction_status = 'pending';
CREATE INDEX IF NOT EXISTS message_media_packet_idx
  ON message_media(packet_id, page_number) WHERE packet_id IS NOT NULL;

-- A live phone call whose session runs the discharge-photo lane (it has the
-- watcher that tells the patient on the call). The ack text and the worker
-- defer to a call only when this is true; any other live call (wound care,
-- in-ED session, Clinical Studio, unverified identity) gets the text instead.
ALTER TABLE streaming_sessions ADD COLUMN IF NOT EXISTS discharge_photos_lane boolean NOT NULL DEFAULT false;

ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'patient_photo_review';

-- Audit rows outlive the photo and the patient, so there are no foreign keys here.
CREATE TABLE IF NOT EXISTS patient_photo_view_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_media_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  user_id uuid,
  organization_id uuid,
  ip_address varchar(64),
  user_agent varchar(300),
  viewed_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS patient_photo_view_audits_media_idx
  ON patient_photo_view_audits(message_media_id, viewed_at DESC);
