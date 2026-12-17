ALTER TABLE message_feedback
ADD COLUMN IF NOT EXISTS monitoring_score_delta integer NOT NULL DEFAULT 0;
