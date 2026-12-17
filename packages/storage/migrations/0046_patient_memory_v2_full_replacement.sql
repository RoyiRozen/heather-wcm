DO $$ BEGIN
  CREATE TYPE "patient_memory_v2_run_status" AS ENUM ('queued', 'running', 'completed', 'failed');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_memory_v2_source" AS ENUM ('voice_conversation', 'sms_conversation', 'admin_note', 'admin_correction', 'clinician_correction');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_memory_v2_topic" AS ENUM ('medications', 'weight', 'symptoms', 'diet', 'activity', 'sdoh', 'caregiver', 'communication', 'goals', 'scheduling', 'other');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_memory_v2_type" AS ENUM ('stable_context', 'baseline', 'behavioral_pattern', 'barrier', 'preference', 'goal', 'correction', 'resolution');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_memory_v2_status" AS ENUM ('active', 'superseded', 'resolved', 'archived');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_memory_v2_importance" AS ENUM ('low', 'medium', 'high', 'critical');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_conversation_loop_status" AS ENUM ('open', 'addressed', 'closed', 'expired');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_conversation_loop_cadence" AS ENUM ('next_conversation', 'every_conversation', 'next_relevant_topic', 'specific_date', 'until_resolved');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "patient_conversation_loop_phase" AS ENUM ('assessment', 'behavioral', 'coaching', 'wrap_up', 'any_relevant');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "patient_memory_v2_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "source" "patient_memory_v2_source" NOT NULL,
  "source_transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE cascade,
  "source_admin_note_id" uuid,
  "conversation_id" uuid,
  "eligible_at" timestamp DEFAULT now() NOT NULL,
  "status" "patient_memory_v2_run_status" DEFAULT 'queued' NOT NULL,
  "model" varchar(100),
  "config_version" varchar(100) NOT NULL,
  "input_summary" jsonb,
  "result_summary" jsonb,
  "error_message" text,
  "error_detail" jsonb,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "patient_memory_v2_runs_source_transcript_uidx"
  ON "patient_memory_v2_runs" ("source_transcript_id")
  WHERE "source_transcript_id" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "patient_memory_v2_runs_source_admin_note_uidx"
  ON "patient_memory_v2_runs" ("source_admin_note_id")
  WHERE "source_admin_note_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "patient_memory_v2_runs_status_eligible_idx"
  ON "patient_memory_v2_runs" ("status", "eligible_at");

CREATE INDEX IF NOT EXISTS "patient_memory_v2_runs_patient_created_idx"
  ON "patient_memory_v2_runs" ("patient_id", "created_at");

CREATE TABLE IF NOT EXISTS "patient_memory_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "run_id" uuid REFERENCES "patient_memory_v2_runs"("id") ON DELETE set null,
  "source" "patient_memory_v2_source" NOT NULL,
  "topic" "patient_memory_v2_topic" NOT NULL,
  "memory_type" "patient_memory_v2_type" NOT NULL,
  "status" "patient_memory_v2_status" DEFAULT 'active' NOT NULL,
  "summary" text NOT NULL,
  "structured_value" jsonb,
  "importance" "patient_memory_v2_importance" DEFAULT 'medium' NOT NULL,
  "observed_at" timestamp NOT NULL,
  "last_confirmed_at" timestamp,
  "expires_at" timestamp,
  "source_conversation_id" uuid,
  "source_transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE set null,
  "source_admin_note_id" uuid,
  "evidence" jsonb NOT NULL,
  "supersedes_memory_event_ids" jsonb,
  "related_memory_event_ids" jsonb,
  "created_by" varchar(40) DEFAULT 'memory_extractor' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "patient_memory_events_patient_topic_idx"
  ON "patient_memory_events" ("patient_id", "topic");

CREATE INDEX IF NOT EXISTS "patient_memory_events_patient_status_idx"
  ON "patient_memory_events" ("patient_id", "status");

CREATE INDEX IF NOT EXISTS "patient_memory_events_source_transcript_idx"
  ON "patient_memory_events" ("source_transcript_id");

CREATE INDEX IF NOT EXISTS "patient_memory_events_run_idx"
  ON "patient_memory_events" ("run_id");

CREATE TABLE IF NOT EXISTS "patient_memory_topic_state" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "topic" "patient_memory_v2_topic" NOT NULL,
  "current_summary" text NOT NULL,
  "key_facts" jsonb NOT NULL,
  "current_baselines" jsonb NOT NULL,
  "active_barriers" jsonb NOT NULL,
  "preferences" jsonb NOT NULL,
  "relevant_history" jsonb NOT NULL,
  "source_memory_event_ids" jsonb NOT NULL,
  "generated_by_model" varchar(100),
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "patient_memory_topic_state_patient_topic_uidx"
  ON "patient_memory_topic_state" ("patient_id", "topic");

CREATE INDEX IF NOT EXISTS "patient_memory_topic_state_patient_idx"
  ON "patient_memory_topic_state" ("patient_id");

CREATE TABLE IF NOT EXISTS "patient_conversation_loops" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "topic" "patient_memory_v2_topic" NOT NULL,
  "status" "patient_conversation_loop_status" DEFAULT 'open' NOT NULL,
  "prompt_intent" text NOT NULL,
  "reason" text NOT NULL,
  "cadence" "patient_conversation_loop_cadence" NOT NULL,
  "suggested_phase" "patient_conversation_loop_phase" DEFAULT 'any_relevant' NOT NULL,
  "priority" varchar(20) DEFAULT 'medium' NOT NULL,
  "due_at" timestamp,
  "expires_at" timestamp,
  "source_memory_event_ids" jsonb,
  "source_transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE set null,
  "source_admin_note_id" uuid,
  "last_addressed_at" timestamp,
  "addressed_conversation_ids" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "patient_conversation_loops_patient_status_idx"
  ON "patient_conversation_loops" ("patient_id", "status");

CREATE INDEX IF NOT EXISTS "patient_conversation_loops_patient_topic_idx"
  ON "patient_conversation_loops" ("patient_id", "topic");

CREATE INDEX IF NOT EXISTS "patient_conversation_loops_due_idx"
  ON "patient_conversation_loops" ("status", "due_at");

CREATE TABLE IF NOT EXISTS "dev_patient_time_overrides" (
  "patient_id" uuid PRIMARY KEY REFERENCES "patients"("id") ON DELETE cascade,
  "simulated_now" timestamp NOT NULL,
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "dev_patient_state_checkpoints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "label" varchar(160) NOT NULL,
  "snapshot" jsonb NOT NULL,
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "dev_patient_state_checkpoints_patient_created_idx"
  ON "dev_patient_state_checkpoints" ("patient_id", "created_at");

DROP TABLE IF EXISTS "patient_memory_topic_summaries";
DROP TABLE IF EXISTS "patient_memories";
DROP TYPE IF EXISTS "patient_memory_topic";
DROP TYPE IF EXISTS "memory_source";
