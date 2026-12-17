-- 0074: openFDA medicine reference cache (FEATURE_MEDICINE_REFERENCE)
--
-- Heather references a patient's medicines on calls, but has no authoritative
-- source for what a drug is FOR, how it works, or its safety profile — she has
-- only the small hardcoded lay-term map (clinical-knowledge.ts). This table is
-- the cache that fills that gap from the US FDA drug label (openFDA
-- /drug/label), gathered once per drug at enrollment.
--
-- It is keyed by the NORMALIZED ACTIVE INGREDIENT (lowercased generic name),
-- not by patient: the FDA label for carvedilol is the same for everyone, so a
-- drug is fetched at most once globally and every later enrollment that names
-- it hits the cache (zero external calls). The per-call lookup Heather makes is
-- then a single indexed read of ONE small row — never a live API call, never
-- the 0.9s openFDA round trip on the phone.
--
-- The long SPL fields (adverse_reactions can be 12K+ chars) are stored TRIMMED
-- to keep rows small and to keep Heather from reading clinician text verbatim;
-- `raw` keeps the extracted subset for a later lay-simplification pass.
--
-- fetch_status records the outcome so a not-found/errored drug is remembered
-- (and not re-hammered on every enrollment): 'ok' | 'not_found' | 'error'.
--
-- Additive + idempotent, per migration conventions.

CREATE TABLE IF NOT EXISTS "medicine_reference" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  -- Lookup key: lowercased active ingredient ("carvedilol"). Unique so the
  -- gather can upsert idempotently and the per-call lookup is index-only.
  "normalized_name" varchar(128) NOT NULL,
  "display_name" varchar(256),
  "source" varchar(32) NOT NULL DEFAULT 'openfda',
  "fda_generic_name" text,
  "fda_brand_name" text,
  -- Trimmed, patient-facing-oriented excerpts of the label fields.
  "purpose" text,                 -- from indications_and_usage
  "how_it_works" text,            -- from mechanism_of_action
  "common_side_effects" text,     -- from adverse_reactions (trimmed)
  "safety_pregnancy" text,        -- from pregnancy
  "safety_nursing" text,          -- from nursing_mothers
  "safety_populations" text,      -- from use_in_specific_populations (renal/hepatic live here)
  -- The extracted subset as fetched, for a later LLM lay-simplification pass.
  "raw" jsonb,
  "fetch_status" varchar(16) NOT NULL DEFAULT 'ok',
  "fetched_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "medicine_reference_normalized_name_idx"
  ON "medicine_reference" ("normalized_name");
