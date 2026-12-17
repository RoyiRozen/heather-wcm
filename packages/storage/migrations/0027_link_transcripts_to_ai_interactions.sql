-- Migration: Link transcripts to ai_interactions
-- Adds transcript_id to ai_interactions table so each interaction can reference
-- its transcript. This column is nullable to handle cases where the patient
-- doesn't pick up the call (no-answer status).

-- 1. Add transcript_id column to ai_interactions
ALTER TABLE ai_interactions
ADD COLUMN IF NOT EXISTS transcript_id UUID REFERENCES transcripts(id) ON DELETE SET NULL;

-- 2. Create index for better query performance
CREATE INDEX IF NOT EXISTS idx_ai_interactions_transcript
ON ai_interactions(transcript_id);

-- 3. Add comment for documentation
COMMENT ON COLUMN ai_interactions.transcript_id IS
'Links to the transcript of the interaction. NULL if patient did not pick up or no transcript was generated.';
