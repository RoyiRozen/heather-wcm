-- Add session-specific prompt fields to transcripts table
-- These store the additional context and protocol provided when starting a session

ALTER TABLE transcripts
ADD COLUMN system_patient_prompt TEXT,
ADD COLUMN assistant_prompt TEXT;

COMMENT ON COLUMN transcripts.system_patient_prompt IS 'Additional patient context provided for this specific session (appended to patient history)';
COMMENT ON COLUMN transcripts.assistant_prompt IS 'Protocol or special instructions for the assistant in this session';
