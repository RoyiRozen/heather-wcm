-- Support public /chat transcript storage without requiring a patient row.
-- Also records visitor identity and terms acceptance metadata for auditability.

ALTER TABLE transcripts
ALTER COLUMN patient_id DROP NOT NULL;

ALTER TABLE transcripts
ADD COLUMN IF NOT EXISTS visitor_id VARCHAR(100),
ADD COLUMN IF NOT EXISTS experience VARCHAR(50),
ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP,
ADD COLUMN IF NOT EXISTS terms_version VARCHAR(50);

CREATE INDEX IF NOT EXISTS transcripts_visitor_id_idx ON transcripts(visitor_id);
CREATE INDEX IF NOT EXISTS transcripts_created_by_user_id_idx ON transcripts(created_by_user_id);

COMMENT ON COLUMN transcripts.visitor_id IS 'Anonymous browser-scoped visitor identifier used for public /chat transcript ownership';
COMMENT ON COLUMN transcripts.experience IS 'Source experience for the transcript, e.g. patient-chat or playground';
COMMENT ON COLUMN transcripts.terms_accepted_at IS 'Timestamp when the user accepted the applicable terms for this transcript';
COMMENT ON COLUMN transcripts.terms_version IS 'Version string for the terms accepted for this transcript';
