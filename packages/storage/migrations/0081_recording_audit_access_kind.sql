-- 0081: Call recording audit — distinguish a download from in-page playback.
--
-- The dashboard gained a "Download mp3" control next to "Play recording". Both
-- go through the same authenticated proxy (requireRecordingAccess + org scope)
-- and both write a row to call_recording_playback_audits, but exporting a file
-- off the platform is a materially different PHI access than streaming it in
-- the browser, so the audit row now says which one happened.
--
-- 'play' is the DB default so every existing row (all playback so far) keeps
-- its meaning, and the playback route can keep omitting the column entirely —
-- it works whether or not this migration has applied. Only the download route
-- sets 'download'.
-- Additive + idempotent, per migration conventions.
--
-- NUMBERING NOTE: this shipped to main ahead of 0079/0080 (consumer agent,
-- still on feature/consumer-heather). When that branch merges, its two journal
-- entries must be re-stamped with a `when` ABOVE this one and ordered after it
-- (or renumbered 0082/0083) — otherwise any DB that already applied 0081 will
-- silently skip them forever (CLAUDE.md, "Journal `when` must exceed…").

ALTER TABLE "call_recording_playback_audits"
  ADD COLUMN IF NOT EXISTS "access_kind" varchar(16) NOT NULL DEFAULT 'play';

COMMENT ON COLUMN "call_recording_playback_audits"."access_kind" IS
  'play = streamed in the dashboard player; download = mp3 saved to the user''s device.';
