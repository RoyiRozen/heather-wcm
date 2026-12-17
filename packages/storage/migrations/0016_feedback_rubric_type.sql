-- Migration: Add rubric type and care coach scores to message_feedback table
-- This enables differentiated feedback for clinical vs care coach evaluation

-- Create rubric type enum
DO $$ BEGIN
    CREATE TYPE rubric_type AS ENUM ('clinical', 'care_coach');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- Add rubric type column to message_feedback table
ALTER TABLE message_feedback ADD COLUMN IF NOT EXISTS rubric_type rubric_type DEFAULT 'clinical';

-- Add care coach rubric score columns
ALTER TABLE message_feedback ADD COLUMN IF NOT EXISTS empathy_score INTEGER;
ALTER TABLE message_feedback ADD COLUMN IF NOT EXISTS trust_score INTEGER;
ALTER TABLE message_feedback ADD COLUMN IF NOT EXISTS clarity_score INTEGER;
ALTER TABLE message_feedback ADD COLUMN IF NOT EXISTS tone_score INTEGER;

-- Add rewritten response column for "Better Response?" feature
ALTER TABLE message_feedback ADD COLUMN IF NOT EXISTS rewritten_response TEXT;

-- Add index for filtering by rubric type
CREATE INDEX IF NOT EXISTS idx_message_feedback_rubric_type ON message_feedback(rubric_type);

COMMENT ON COLUMN message_feedback.rubric_type IS 'Type of rubric used: clinical (for physicians/residents) or care_coach (for care managers)';
COMMENT ON COLUMN message_feedback.empathy_score IS 'Care coach rubric: validates emotions (1-5)';
COMMENT ON COLUMN message_feedback.trust_score IS 'Care coach rubric: builds partnership (1-5)';
COMMENT ON COLUMN message_feedback.clarity_score IS 'Care coach rubric: uses simple language (1-5)';
COMMENT ON COLUMN message_feedback.tone_score IS 'Care coach rubric: appropriate conversational tone (1-5)';
COMMENT ON COLUMN message_feedback.rewritten_response IS 'Suggested better response from care coach reviewers';
