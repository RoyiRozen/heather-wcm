-- Interaction Scoring: Add columns for outcome tracking, scoring, and explanations
-- This migration extends the interaction_checklists table with scorecard fields

-- Add channel and outcome tracking
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "channel" VARCHAR(10);
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "outcome" VARCHAR(30);
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "attempt_number" INTEGER DEFAULT 1;
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "missing_items" JSONB DEFAULT '[]';
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "severity" VARCHAR(20);

-- Add scorecard fields
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "coverage_score" DECIMAL(5, 2);
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "safety_score" DECIMAL(5, 2);
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "engagement_score" DECIMAL(5, 2);
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "overall_score" DECIMAL(5, 2);
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "score_explanation" JSONB;

-- Add linkages
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "escalation_id" UUID REFERENCES "escalations"("id") ON DELETE SET NULL;
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "tasks_created" JSONB DEFAULT '[]';

-- Create indexes for common queries
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_outcome" ON "interaction_checklists"("outcome");
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_severity" ON "interaction_checklists"("severity");
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_overall_score" ON "interaction_checklists"("overall_score");
CREATE INDEX IF NOT EXISTS "idx_interaction_checklists_escalation" ON "interaction_checklists"("escalation_id");

-- Create enum types for validation (optional, for application-level use)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'interaction_outcome') THEN
    CREATE TYPE interaction_outcome AS ENUM (
      'completed',
      'partial',
      'no_answer',
      'voicemail',
      'refused',
      'escalated'
    );
  END IF;
  
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'interaction_severity') THEN
    CREATE TYPE interaction_severity AS ENUM (
      'green',
      'yellow',
      'red'
    );
  END IF;
END
$$;

-- Add comments for documentation
COMMENT ON COLUMN "interaction_checklists"."channel" IS 'Communication channel: call or sms';
COMMENT ON COLUMN "interaction_checklists"."outcome" IS 'Interaction outcome: completed, partial, no_answer, voicemail, refused, escalated';
COMMENT ON COLUMN "interaction_checklists"."attempt_number" IS 'Which attempt this is for reaching the patient';
COMMENT ON COLUMN "interaction_checklists"."missing_items" IS 'JSON array of checklist items not completed: [{key, reason}]';
COMMENT ON COLUMN "interaction_checklists"."severity" IS 'Risk severity based on conversation: green, yellow, red';
COMMENT ON COLUMN "interaction_checklists"."coverage_score" IS 'Percentage of required checklist items completed (0-100)';
COMMENT ON COLUMN "interaction_checklists"."safety_score" IS 'Score for escalation correctness (0-100)';
COMMENT ON COLUMN "interaction_checklists"."engagement_score" IS 'Score for patient responsiveness (0-100)';
COMMENT ON COLUMN "interaction_checklists"."overall_score" IS 'Weighted composite score (0-100)';
COMMENT ON COLUMN "interaction_checklists"."score_explanation" IS 'JSON object with human-readable explanations for each score component';
COMMENT ON COLUMN "interaction_checklists"."escalation_id" IS 'Reference to escalation if one was triggered';
COMMENT ON COLUMN "interaction_checklists"."tasks_created" IS 'JSON array of tasks created from this interaction: [{type, id, description}]';

