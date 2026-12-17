-- 0085: ED cadence extension — needs assessment + cadence decision record (Blocks 27–29). Additive, idempotent.
CREATE TABLE IF NOT EXISTS "patient_needs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid,
  "need_type" varchar(20) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'open',
  "summary" text NOT NULL,
  "evidence" jsonb,
  "time_sensitivity" jsonb,
  "source" varchar(30) NOT NULL DEFAULT 'post_call',
  "day_key" varchar(10) NOT NULL,
  "assessed_at" timestamp NOT NULL DEFAULT now(),
  "resolved_at" timestamp
);
CREATE INDEX IF NOT EXISTS "patient_needs_patient_day_idx" ON "patient_needs" ("patient_id", "day_key");
CREATE INDEX IF NOT EXISTS "patient_needs_open_idx" ON "patient_needs" ("patient_id") WHERE "status" = 'open';

CREATE TABLE IF NOT EXISTS "cadence_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "patient_protocol_id" uuid,
  "decided_at" timestamp NOT NULL DEFAULT now(),
  "inputs" jsonb NOT NULL,
  "decision" jsonb NOT NULL,
  "reasoning" text NOT NULL,
  "evidence_tags" jsonb,
  "envelope_checks" jsonb NOT NULL,
  "source" varchar(30) NOT NULL DEFAULT 'reasoner',
  "review_verdict" varchar(30),
  "review_note" text,
  "reviewed_by_user_id" uuid,
  "reviewed_at" timestamp
);
CREATE INDEX IF NOT EXISTS "cadence_decisions_patient_idx" ON "cadence_decisions" ("patient_id", "decided_at");
