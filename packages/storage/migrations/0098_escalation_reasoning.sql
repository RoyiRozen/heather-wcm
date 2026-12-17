-- 0098 (2026-09-01): the audit trail for the compound-signal reasoner.
--
-- CTP #3 Block 4.1. Kay, Aug 21, on the gap this closes: "it's that gap
-- between picking up on what we've discovered and actually doing something
-- about it." Jeanette's call had a held Entresto, three days of fatigue, and no
-- weight — flagged as one held medicine.
--
-- Every row records WHICH rule fired, at what version, on WHAT facts, and what
-- it did. Clinicians need to see why a tier moved, and a decision nobody can
-- reconstruct is a decision nobody will trust. Conviction is always 1.0: this
-- pass is deterministic and no model participates in the tier decision.
--
-- Idempotency: (transcript_id, rule_id) is unique, so re-running the pass over
-- the same call cannot create duplicate actions.
--
-- Additive + idempotent.
CREATE TABLE IF NOT EXISTS "escalation_reasoning" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "escalation_id" uuid REFERENCES "escalations"("id") ON DELETE SET NULL,
  "rule_id" varchar(80) NOT NULL,
  "rule_version" integer NOT NULL DEFAULT 1,
  "action" varchar(40) NOT NULL,
  "rationale" text NOT NULL,
  "inputs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "conviction" numeric(3,2) NOT NULL DEFAULT 1.00,
  "tier_before" varchar(20),
  "tier_after" varchar(20),
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "escalation_reasoning_call_rule_idx"
  ON "escalation_reasoning" ("transcript_id", "rule_id");

CREATE INDEX IF NOT EXISTS "escalation_reasoning_patient_idx"
  ON "escalation_reasoning" ("patient_id", "created_at" DESC);
