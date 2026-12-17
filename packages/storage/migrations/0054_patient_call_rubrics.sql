-- Per-patient learned outreach rubric (CC-15 "best time to call").
-- One row per patient, upserted by the Fable rubric engine after calls:
-- recommended local-time windows, channel preference, and conversational
-- approach notes that maximize engagement once the patient picks up.
-- Additive + idempotent per migration conventions.

CREATE TABLE IF NOT EXISTS "patient_call_rubrics" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL UNIQUE REFERENCES "patients"("id") ON DELETE CASCADE,
  -- [{weekdays: ["mon","tue",...], startHour: 10, endHour: 12}] patient-local
  "recommended_windows" jsonb NOT NULL DEFAULT '[]',
  "timezone" varchar(50) NOT NULL DEFAULT 'America/New_York',
  -- 'voice' | 'sms_first' (null = no learned preference)
  "channel_preference" varchar(20),
  -- non-clinical conversational hints injected into the voice prompt
  "approach_notes" text,
  "confidence" numeric(3,2),
  "rationale" text,
  "key_signals" jsonb NOT NULL DEFAULT '[]',
  -- deterministic weekday x daypart stats snapshot the model reasoned over
  "stats_snapshot" jsonb,
  "calls_analyzed" integer NOT NULL DEFAULT 0,
  "last_call_at" timestamp,
  "model" varchar(100),
  "config_version" varchar(60),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "patient_call_rubrics_updated_idx"
  ON "patient_call_rubrics" ("updated_at");
