-- 0129 - triage decisions (2026-11-22, docs/triage-decision/PLAN.md).
--
-- One row per triage decision. In shadow mode the new decision runs beside
-- today's logic and both are kept here for comparison. Written only by
-- apps/api/src/lib/triage-decision/shadow.ts. The patient's words are never
-- stored (words_sha256 only). No foreign keys on purpose: an insert here must
-- never fail or block because of another table.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "triage_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid,
  "transcript_id" uuid,
  "channel" varchar(8) NOT NULL,
  "setting" varchar(8) NOT NULL,
  "mode" varchar(8) NOT NULL,
  "step" varchar(12) NOT NULL,
  "asking_key" varchar(24),
  "today_tier" varchar(8),
  "destination" varchar(32),
  "care_team" varchar(16),
  "tier" varchar(8),
  "decided_by" varchar(12),
  "red_sign_id" varchar(120),
  "adjustments" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "compared_to_discharge" varchar(12) NOT NULL,
  "happening_now" varchar(8) NOT NULL,
  "proposal_status" varchar(12) NOT NULL,
  "reason" varchar(240),
  "prompt_version" varchar(40) NOT NULL,
  "model" varchar(80),
  "latency_ms" integer,
  "words_sha256" varchar(64) NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "triage_decisions_created_idx" ON "triage_decisions" ("created_at");
CREATE INDEX IF NOT EXISTS "triage_decisions_patient_idx" ON "triage_decisions" ("patient_id");
