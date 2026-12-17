-- 0121 - Symptom check: "Heather asks before she alarms" (FEATURE_SYMPTOM_CHECK,
-- off by default; ED pilot program WS-E, sibling 2; docs/symptom-check/).
--
-- symptom_checks: one row per check. A patient mentions chest pain (every lane),
--   breathing or heartbeat (non-ED lanes) with no immediate-911 sign; Heather
--   asks a few fixed questions; the tables in clinical/symptom_checks.v1.json
--   decide RED, YELLOW or GREEN, or the check is left unresolved and escalates.
--   answers holds enums and numbers only; opening_words is capped at 160
--   characters (the page quotes it anyway). No other free text.
--
-- At most one open check (asking or unresolved) per patient and family, and one
-- asking check per patient, across channels (the partial unique indexes).
--
-- Written only by packages/triage/src/symptom-check/state.ts.
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "symptom_checks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "organization_id" uuid,
  "channel" varchar(8) NOT NULL,
  "conversation_key" varchar(160) NOT NULL,
  "transcript_id" uuid,
  "episode_key" varchar(160) NOT NULL,
  "family" varchar(16) NOT NULL,
  "lane" varchar(8) NOT NULL,
  "setting" varchar(8) NOT NULL DEFAULT 'at_home',
  "identity_verified" boolean NOT NULL DEFAULT false,
  "status" varchar(16) NOT NULL DEFAULT 'asking',
  "decision" varchar(8),
  "rule" varchar(64),
  "answers" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "asked" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "reasked" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "held" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "paged_for" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "questions_asked" integer NOT NULL DEFAULT 0,
  "reasks" integer NOT NULL DEFAULT 0,
  "unanswered_replies" integer NOT NULL DEFAULT 0,
  "pending_question" varchar(40),
  "opening_words" varchar(160),
  "answer_due_at" timestamp,
  "last_seen_at" timestamp,
  "decided_at" timestamp,
  "unresolved_reason" varchar(16),
  "escalate_after" timestamp,
  "escalation_claimed_at" timestamp,
  "escalation_id" uuid REFERENCES "escalations"("id") ON DELETE SET NULL,
  "escalation_level" varchar(16),
  "observation_id" uuid,
  "unresolved_text_at" timestamp,
  "close_reason" varchar(24),
  "config_version" varchar(80) NOT NULL,
  "version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "symptom_checks_open_family_uq"
  ON "symptom_checks" ("patient_id", "family")
  WHERE "status" IN ('asking', 'unresolved');
CREATE UNIQUE INDEX IF NOT EXISTS "symptom_checks_asking_patient_uq"
  ON "symptom_checks" ("patient_id")
  WHERE "status" = 'asking';
CREATE INDEX IF NOT EXISTS "symptom_checks_sms_due_idx"
  ON "symptom_checks" ("answer_due_at")
  WHERE "status" = 'asking' AND "channel" = 'sms';
CREATE INDEX IF NOT EXISTS "symptom_checks_live_seen_idx"
  ON "symptom_checks" ("last_seen_at")
  WHERE "status" = 'asking' AND "channel" <> 'sms';
CREATE INDEX IF NOT EXISTS "symptom_checks_unescalated_idx"
  ON "symptom_checks" ("escalate_after")
  WHERE "escalation_id" IS NULL AND "decision" IN ('red', 'yellow');
CREATE INDEX IF NOT EXISTS "symptom_checks_patient_idx"
  ON "symptom_checks" ("patient_id", "family", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "symptom_checks_conversation_idx"
  ON "symptom_checks" ("conversation_key");
