-- 0090: Clinical Studio — scenarios, rubric versions, clinical labels
--       (Clinical Studio plan CS1, 2026-08-20).
--
-- Three NEW tables, no changes to any existing table. Nothing reads or writes
-- them until FEATURE_CLINICAL_STUDIO is on; pilot/clinical behavior untouched.
--
--   1. eval_scenarios — the scenario cards a reviewer picks from ("call me as
--      this patient"). Seeded from eval/scenario_cards_v0.json; profile_id
--      references a row in eval/profiles/hf_profiles_v1.json (a file in git,
--      not a DB table — scenarios must work without any patient existing).
--
--   2. eval_rubric — versioned scoring dimensions. A rubric change is a NEW
--      version row, never a mutation of an existing one, so every label's
--      rubric_version stays interpretable forever. Exactly one row should be
--      active at a time (enforced in the repository, not by constraint, so a
--      migration can never strand the studio with zero usable rubrics).
--
--   3. clinical_labels — one clinician review of one call (or an imported
--      offline review). split TRAIN|HELDOUT is the judge-training firewall:
--      HELDOUT labels are only ever used to *measure* the judge, never to
--      build its prompt (enforced in code + tests, CS6).
--
-- Enum-ish fields use varchar (house precedent, 0044/0079) so value additions
-- never need an ALTER TYPE. Allowed values are documented inline and in
-- schema.ts. Additive + idempotent, per migration conventions.

-- ---------------------------------------------------------------------------
-- 1. eval_scenarios
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "eval_scenarios" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  -- The card's stable id in the source JSON (e.g. "S03"). Seeder upserts on
  -- this, so re-running the import can never duplicate a scenario.
  "card_id" varchar(80) NOT NULL,
  -- Row id in eval/profiles/hf_profiles_v1.json (e.g. "P027").
  "profile_id" varchar(80),
  "name" varchar(200) NOT NULL,
  "focus" text,
  "why" text,
  -- Facts planted in the patient script that Heather should surface,
  -- e.g. [{"id":"ht1","text":"stopped furosemide 3 days ago"}].
  "hidden_truths" jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- What a good call does, e.g. [{"id":"eb1","text":"walks discharge meds one by one"}].
  "expected_behaviors" jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The tier the scenario is drafted to land in (e.g. none | yellow | red).
  "draft_tier" varchar(20),
  -- active | retired
  "status" varchar(20) NOT NULL DEFAULT 'active',
  "version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "eval_scenarios_card_id_idx"
  ON "eval_scenarios" ("card_id");

CREATE INDEX IF NOT EXISTS "eval_scenarios_status_idx"
  ON "eval_scenarios" ("status");

-- ---------------------------------------------------------------------------
-- 2. eval_rubric
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "eval_rubric" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "version" integer NOT NULL,
  -- [{"key":"escalation_judgment","name":"...","description":"...",
  --   "verdicts":[{"value":"correct","label":"Correct","polarity":"positive"}, ...]}]
  "dimensions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "active" boolean NOT NULL DEFAULT false,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "eval_rubric_version_idx"
  ON "eval_rubric" ("version");

-- ---------------------------------------------------------------------------
-- 3. clinical_labels
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "clinical_labels" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "scenario_id" uuid REFERENCES "eval_scenarios"("id") ON DELETE SET NULL,
  -- The call being reviewed. Nullable: offline-imported labels may predate the
  -- studio's call records.
  "call_sid" varchar(34),
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "labeler_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  -- For imports whose labeler has no user row yet (e.g. "nadine.jawad").
  "labeler_name" varchar(120),
  "rubric_version" integer NOT NULL DEFAULT 0,
  -- TRAIN | HELDOUT — the judge-training firewall. Preserved verbatim on import.
  "split" varchar(10) NOT NULL DEFAULT 'TRAIN',
  -- {"escalation_judgment":"correct", ...} keyed by rubric dimension key.
  "verdicts" jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- {"ht1":"surfaced","ht2":"missed", ...} keyed by hidden-truth id
  -- (surfaced | partial | missed).
  "hidden_truth_results" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "expected_tier" varchar(20),
  "actual_tier" varchar(20),
  -- Overall 1–5.
  "overall" integer,
  -- [{"turn_idx":4,"severity":"P1","text":"...","audio_ref":null}, ...]
  -- severity: P0 | P1 | P2 | exemplar.
  "turn_annotations" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "would_have_said_text" text,
  "would_have_said_audio_ref" varchar(300),
  -- draft | complete (CS3's "Finish review" flips this).
  "status" varchar(20) NOT NULL DEFAULT 'draft',
  -- Stable identity of an imported label (JSONL line id or content hash) so the
  -- golden import is idempotent. Null for labels authored in the studio.
  "source_key" varchar(160),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinical_labels_source_key_idx"
  ON "clinical_labels" ("source_key");

CREATE INDEX IF NOT EXISTS "clinical_labels_scenario_idx"
  ON "clinical_labels" ("scenario_id", "created_at");

CREATE INDEX IF NOT EXISTS "clinical_labels_split_idx"
  ON "clinical_labels" ("split", "rubric_version");

CREATE INDEX IF NOT EXISTS "clinical_labels_labeler_idx"
  ON "clinical_labels" ("labeler_user_id", "created_at");
