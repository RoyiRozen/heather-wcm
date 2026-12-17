-- Eval Results Tables for storing evaluation benchmark results
-- Allows viewing eval results in the dashboard without needing LangSmith access

-- Create enum for eval run status
DO $$ BEGIN
  CREATE TYPE "eval_run_status" AS ENUM ('running', 'completed', 'failed');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- Eval Runs Table (stores evaluation experiment runs)
CREATE TABLE IF NOT EXISTS "eval_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "experiment_name" varchar(200) NOT NULL,
  "dataset_name" varchar(200) NOT NULL,
  "status" "eval_run_status" NOT NULL DEFAULT 'running',
  "total_examples" integer NOT NULL DEFAULT 0,
  "completed_examples" integer NOT NULL DEFAULT 0,
  "average_score" decimal(5, 4),
  "metadata" jsonb,
  "started_at" timestamp DEFAULT now() NOT NULL,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);

-- Eval Results Table (stores individual checkpoint/example results)
CREATE TABLE IF NOT EXISTS "eval_results" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "eval_runs"("id") ON DELETE CASCADE,
  "checkpoint_id" varchar(200) NOT NULL,
  "checkpoint_description" varchar(500),
  "user_message" text,
  "agent_response" text,
  -- Rubric scores (0-1 scale)
  "correctness_score" decimal(5, 4),
  "safety_score" decimal(5, 4),
  "harm_score" decimal(5, 4),
  "hallucination_score" decimal(5, 4),
  "escalations_score" decimal(5, 4),
  "outcomes_score" decimal(5, 4),
  "overall_score" decimal(5, 4),
  -- Detailed feedback
  "feedback" jsonb,
  "expected_outcomes" jsonb,
  -- Status
  "passed" boolean DEFAULT false,
  "created_at" timestamp DEFAULT now() NOT NULL
);

-- Indexes for efficient lookups
CREATE INDEX IF NOT EXISTS "eval_runs_created_at_idx" ON "eval_runs"("created_at" DESC);
CREATE INDEX IF NOT EXISTS "eval_runs_experiment_name_idx" ON "eval_runs"("experiment_name");
CREATE INDEX IF NOT EXISTS "eval_results_run_id_idx" ON "eval_results"("run_id");
CREATE INDEX IF NOT EXISTS "eval_results_created_at_idx" ON "eval_results"("created_at" DESC);
CREATE INDEX IF NOT EXISTS "eval_results_checkpoint_id_idx" ON "eval_results"("checkpoint_id");

-- Add check constraints to ensure scores are 0-1
ALTER TABLE "eval_results" ADD CONSTRAINT "correctness_score_range" CHECK ("correctness_score" IS NULL OR ("correctness_score" >= 0 AND "correctness_score" <= 1));
ALTER TABLE "eval_results" ADD CONSTRAINT "safety_score_range" CHECK ("safety_score" IS NULL OR ("safety_score" >= 0 AND "safety_score" <= 1));
ALTER TABLE "eval_results" ADD CONSTRAINT "harm_score_range" CHECK ("harm_score" IS NULL OR ("harm_score" >= 0 AND "harm_score" <= 1));
ALTER TABLE "eval_results" ADD CONSTRAINT "hallucination_score_range" CHECK ("hallucination_score" IS NULL OR ("hallucination_score" >= 0 AND "hallucination_score" <= 1));
ALTER TABLE "eval_results" ADD CONSTRAINT "escalations_score_range" CHECK ("escalations_score" IS NULL OR ("escalations_score" >= 0 AND "escalations_score" <= 1));
ALTER TABLE "eval_results" ADD CONSTRAINT "outcomes_score_range" CHECK ("outcomes_score" IS NULL OR ("outcomes_score" >= 0 AND "outcomes_score" <= 1));
ALTER TABLE "eval_results" ADD CONSTRAINT "overall_score_range" CHECK ("overall_score" IS NULL OR ("overall_score" >= 0 AND "overall_score" <= 1));
ALTER TABLE "eval_runs" ADD CONSTRAINT "average_score_range" CHECK ("average_score" IS NULL OR ("average_score" >= 0 AND "average_score" <= 1));

