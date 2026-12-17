ALTER TABLE "streaming_sessions"
  ADD COLUMN IF NOT EXISTS "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "end_reason" varchar(40),
  ADD COLUMN IF NOT EXISTS "end_detail" text;
