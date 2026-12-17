-- Inbound MMS media (2026-09-21) — a patient can text Heather a photo.
--
-- Two uses from the 2026-09-21 call:
--   1. "What do you have on your discharge note? Oh, can you take a picture of
--      this?" — the patient photographs their discharge paperwork and Heather
--      reads it, which is how she gets context when there is no EHR feed.
--   2. "people always take a picture of their stitches and, like, is this
--      normal?" — a wound/site photo. THAT ONE IS NEVER INTERPRETED BY HEATHER.
--      It is stored, acknowledged, and routed to a human.
--
-- WHY A SEPARATE TABLE, not columns on `messages`:
--   - `messages.content` is NOT NULL and a photo-only MMS has no text;
--   - `channel` is a shared pgEnum used by three tables, so adding 'mms' to it
--     is a wider change than this needs;
--   - one MMS can carry several attachments (Twilio posts MediaUrl0..N), which
--     is a one-to-many the `messages` row cannot express.
-- This mirrors the existing `call_recordings` split from `call_records`.
--
-- WHAT IS AND IS NOT STORED: we keep Twilio's media URL and fetch through it
-- with account auth; the bytes are NOT copied into our own storage. So the
-- image lives on Twilio until someone deletes it there. That is a deliberate,
-- reviewable choice recorded in docs/IMPLEMENTATION_READINESS.md, not an
-- oversight — a private bucket is the follow-up, and `stored_locator` is the
-- column that will hold it when that lands.
--
-- Additive and idempotent. Nothing reads this unless FEATURE_PATIENT_PHOTOS is on.

CREATE TABLE IF NOT EXISTS message_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,

  -- Twilio's ordering within the one inbound message (MediaUrl0 -> 0).
  media_index integer NOT NULL CHECK (media_index >= 0),
  -- Twilio-hosted URL. Requires account auth to fetch; never public.
  twilio_media_url text NOT NULL,
  content_type varchar(80) NOT NULL,
  twilio_message_sid varchar(34),

  -- What the patient said this photo IS. Heather asks; she does not guess from
  -- pixels. 'unclassified' is the honest default and is what a photo stays as
  -- when nobody has said what it shows.
  kind varchar(24) NOT NULL DEFAULT 'unclassified'
    CHECK (kind IN ('unclassified', 'discharge_document', 'wound_or_site', 'other', 'declined')),

  -- DISCHARGE PHOTOS ONLY. Text read off the image by the existing vision OCR
  -- path. NULL for every other kind: a wound photo is never sent to a model.
  extracted_text text,
  extraction_status varchar(16) NOT NULL DEFAULT 'pending'
    CHECK (extraction_status IN ('pending', 'skipped', 'succeeded', 'failed')),
  extraction_error text,
  extraction_model varchar(60),

  -- Set when a wound/site photo has been put in front of the care team. This is
  -- the whole handling for that kind: route to a human, never assess.
  routed_to_care_team_at timestamp,

  -- Reserved for the private-bucket follow-up (an opaque locator such as
  -- s3://bucket/key), so moving off Twilio-hosted media needs no migration.
  stored_locator text,

  created_at timestamp NOT NULL DEFAULT now()
);

-- One row per attachment per message; a Twilio webhook retry re-delivers the
-- same payload and must not create duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS message_media_message_index_idx
  ON message_media(message_id, media_index);

CREATE INDEX IF NOT EXISTS message_media_patient_created_idx
  ON message_media(patient_id, created_at DESC);

-- The care-team queue: wound/site photos still waiting on a human.
CREATE INDEX IF NOT EXISTS message_media_unrouted_idx
  ON message_media(patient_id, kind)
  WHERE routed_to_care_team_at IS NULL;
