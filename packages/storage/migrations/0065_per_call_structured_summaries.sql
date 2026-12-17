-- Per-call continuity notes, structured by protocol topic.
--
-- 0064 made patient_call_summaries one row per patient (unique on patient_id,
-- upserted after every call). That meant each call destroyed the previous note,
-- so the test lab could only ever show one summary no matter which checkpoint
-- was selected, and a redone checkpoint took the earlier day's note down with it.
--
-- This keys the table on the SOURCE CALL instead. "The latest note for a patient"
-- becomes an ORDER BY generated_at DESC LIMIT 1, which is what the live voice path
-- already wants, and every past call keeps its own row for the per-day display.
--
-- `structured` holds the same note broken into topic-tagged items so Heather can
-- raise each one at its own step of the protocol (medications during the
-- medication review, fluids during fluids) instead of front-loading everything.
-- Nullable: rows written before this migration have prose only, and the readers
-- fall back to `summary` when it is absent.

ALTER TABLE "patient_call_summaries"
  ADD COLUMN IF NOT EXISTS "structured" jsonb;

-- One note per call. Existing rows have at most one row per patient, so this can
-- only conflict if two rows already share a transcript, which the old unique
-- constraint made impossible.
DROP INDEX IF EXISTS "patient_call_summaries_patient_uidx";

CREATE UNIQUE INDEX IF NOT EXISTS "patient_call_summaries_transcript_uidx"
  ON "patient_call_summaries" ("source_transcript_id")
  WHERE "source_transcript_id" IS NOT NULL;

-- The hot read is "most recent note for this patient".
CREATE INDEX IF NOT EXISTS "patient_call_summaries_patient_generated_idx"
  ON "patient_call_summaries" ("patient_id", "generated_at" DESC);
