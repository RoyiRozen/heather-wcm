-- Make the per-call summary index usable as an ON CONFLICT target.
--
-- 0065 created it as a PARTIAL unique index (WHERE source_transcript_id IS NOT
-- NULL). Postgres will not match `ON CONFLICT (source_transcript_id)` to a
-- partial index unless the statement repeats the same predicate, so every
-- upsert failed with "there is no unique or exclusion constraint matching the
-- ON CONFLICT specification" and NO continuity note has been written since 0065.
--
-- The predicate was unnecessary in the first place: a plain unique index on a
-- nullable column already allows unlimited NULL rows, because Postgres treats
-- NULLs as distinct for uniqueness. So a non-partial index gives the same
-- guarantee (one summary per call, any number of transcript-less rows) and can
-- be used as a conflict target.

DROP INDEX IF EXISTS "patient_call_summaries_transcript_uidx";

CREATE UNIQUE INDEX IF NOT EXISTS "patient_call_summaries_transcript_uidx"
  ON "patient_call_summaries" ("source_transcript_id");
