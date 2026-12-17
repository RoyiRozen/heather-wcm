-- Conversation Safety Audit V1.
-- Additive/idempotent storage for post-conversation audit runs, findings, and
-- structured triage_escalation decisions.

DO $$ BEGIN
  CREATE TYPE "conversation_audit_run_status" AS ENUM ('queued', 'running', 'completed', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "conversation_audit_finding_type" AS ENUM (
    'underescalation',
    'overescalation',
    'tool_call_failed',
    'tool_call_omitted',
    'tool_result_ignored',
    'follow_up_needed'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "conversation_audit_zone" AS ENUM ('red', 'yellow', 'none', 'unclear');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "conversation_audit_finding_status" AS ENUM (
    'open',
    'valid',
    'dismissed',
    'converted_to_escalation',
    'follow_up_created'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "conversation_audit_dismiss_reason" AS ENUM (
    'incorrect_evidence',
    'patient_baseline_explains_it',
    'already_handled',
    'not_clinically_significant',
    'duplicate',
    'policy_mismatch',
    'other'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "conversation_audit_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "conversation_id" uuid NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE set null,
  "channel" varchar(10),
  "session_id" varchar(120),
  "eligible_at" timestamp NOT NULL,
  "status" "conversation_audit_run_status" DEFAULT 'queued' NOT NULL,
  "model" varchar(100),
  "config_version" varchar(100),
  "policy_source" text DEFAULT 'docs/escalation_zones_daniels.md' NOT NULL,
  "input_summary" jsonb,
  "result_summary" jsonb,
  "error_message" text,
  "error_details" jsonb,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "conversation_audit_runs_transcript_id_unique"
  ON "conversation_audit_runs" ("transcript_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_audit_runs_status_eligible_idx"
  ON "conversation_audit_runs" ("status", "eligible_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_audit_runs_patient_created_idx"
  ON "conversation_audit_runs" ("patient_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_audit_runs_conversation_id_idx"
  ON "conversation_audit_runs" ("conversation_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "conversation_audit_findings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "conversation_audit_runs"("id") ON DELETE cascade,
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "conversation_id" uuid NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE set null,
  "finding_type" "conversation_audit_finding_type" NOT NULL,
  "zone" "conversation_audit_zone" NOT NULL,
  "confidence" numeric(3, 2) DEFAULT '0.50' NOT NULL,
  "summary" text NOT NULL,
  "observed_behavior" text,
  "expected_behavior" text,
  "recommended_action" text,
  "transcript_evidence" jsonb NOT NULL,
  "policy_citations" jsonb NOT NULL,
  "related_tool_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "related_escalation_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "suggested_prompt_type" varchar(100),
  "suggested_level" "escalation_level",
  "high_priority" boolean DEFAULT false NOT NULL,
  "review_status" "conversation_audit_finding_status" DEFAULT 'open' NOT NULL,
  "dismissal_reason" "conversation_audit_dismiss_reason",
  "reviewer_notes" text,
  "reviewed_at" timestamp,
  "reviewed_by_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "converted_escalation_id" uuid REFERENCES "escalations"("id") ON DELETE set null,
  "follow_up_pending_item_id" uuid REFERENCES "pending_items"("id") ON DELETE set null,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "conversation_audit_findings_dedupe_idx"
  ON "conversation_audit_findings" ("conversation_id", "finding_type", "zone");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_audit_findings_run_idx"
  ON "conversation_audit_findings" ("run_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_audit_findings_status_priority_idx"
  ON "conversation_audit_findings" ("review_status", "high_priority");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_audit_findings_patient_idx"
  ON "conversation_audit_findings" ("patient_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "conversation_triage_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE set null,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE set null,
  "conversation_id" uuid,
  "action" varchar(20),
  "status" varchar(40) NOT NULL,
  "suspected_type" varchar(80),
  "baseline_known" boolean,
  "new_or_worsening" varchar(30),
  "uncertainty" varchar(20),
  "zone" "conversation_audit_zone" DEFAULT 'unclear' NOT NULL,
  "level" "escalation_level",
  "prompt_type" varchar(100),
  "patient_statement" text,
  "evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "red_flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "associated_symptoms" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "volunteered_vitals_or_device_data" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "clinician_summary_facts" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "missing_facts" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "reason_for_heather" text,
  "raw_input" jsonb,
  "raw_output" jsonb NOT NULL,
  "escalation_id" uuid REFERENCES "escalations"("id") ON DELETE set null,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_triage_decisions_transcript_idx"
  ON "conversation_triage_decisions" ("transcript_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_triage_decisions_patient_created_idx"
  ON "conversation_triage_decisions" ("patient_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversation_triage_decisions_status_idx"
  ON "conversation_triage_decisions" ("status");
