-- ED comprehension loop (2026-09-21) — preserve BEFORE/AFTER teach-back evidence.
--
-- Why a new table instead of widening teach_back_results:
-- teach_back_results carries UNIQUE (transcript_id, item_key) and the repository
-- upserts on it, so the post-teaching answer OVERWRITES the baseline answer. The
-- patient's first words -- the evidence of what they understood before Heather
-- taught anything -- were never recoverable. Measuring "what changed" is
-- therefore impossible on the old shape, not merely unreported.
--
-- teach_back_results is kept EXACTLY as-is and keeps its meaning ("where the
-- patient finally landed on this call"), so every existing reader -- the
-- Comprehension card, the prompt's history map, the de-identified export, the
-- second reader -- continues to work untouched. This table is the append-only
-- attempt ledger underneath it.
--
-- Additive and idempotent. Nothing reads it unless FEATURE_ED_COMPREHENSION is on.

CREATE TABLE IF NOT EXISTS teach_back_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  -- SET NULL, matching teach_back_results: an attempt survives the Test Lab's
  -- clear-history flow.
  transcript_id uuid REFERENCES transcripts(id) ON DELETE SET NULL,
  item_key varchar(60) NOT NULL,

  -- Episode scoping. A `correct` from a PREVIOUS ED visit must not suppress
  -- assessment in a new episode, so comprehension memory is keyed by episode,
  -- never by patient alone.
  episode_key varchar(120) NOT NULL,

  -- Which assessment this is. 'baseline' is the answer BEFORE any teaching on
  -- this item in this contact; 'reassessment' is after a re-teach; 'retention'
  -- is a later contact re-checking an item that was already resolved.
  stage varchar(16) NOT NULL CHECK (stage IN ('baseline', 'reassessment', 'retention')),

  -- Monotonic per (transcript, item): 1 = first ask. Makes ordering explicit
  -- instead of inferring it from created_at, which ties under retries.
  attempt_number integer NOT NULL CHECK (attempt_number > 0),

  -- Heather's live judgement. 'unscorable' is a first-class outcome: garbled
  -- audio, silence, or a bare "yes" is NOT evidence of understanding and must
  -- never be recorded as correct or incorrect.
  outcome varchar(12) NOT NULL CHECK (outcome IN ('correct', 'partial', 'incorrect', 'unscorable')),
  patient_words text,
  missing_concepts jsonb,

  -- Provenance of the rubric this attempt was judged against. A later content
  -- revision must not silently re-use a grade made under the old rubric.
  rubric_version varchar(40),
  content_version varchar(40),
  diagnosis varchar(40),
  language varchar(8),
  phase varchar(20),

  -- Independent second reader. Bound to THIS attempt, so a late or slow scorer
  -- result can never land on a different answer than the one it read.
  scored_outcome varchar(12) CHECK (scored_outcome IN ('correct', 'partial', 'incorrect', 'unscorable')),
  scored_confidence numeric(4, 3),
  scored_missing_concepts jsonb,
  scorer_model varchar(60),
  scorer_version varchar(40),
  scored_at timestamp,
  -- Set when scoring was attempted and failed. An honest error state; the
  -- answer is still preserved and mastery is never silently promoted.
  scoring_error text,

  required boolean,
  created_at timestamp NOT NULL DEFAULT now()
);

-- Idempotent write key. A duplicate tool call or a webhook retry re-sending the
-- same attempt collapses onto the same row instead of inventing a second one.
CREATE UNIQUE INDEX IF NOT EXISTS teach_back_attempts_unique_idx
  ON teach_back_attempts(transcript_id, item_key, stage, attempt_number)
  WHERE transcript_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS teach_back_attempts_patient_created_idx
  ON teach_back_attempts(patient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS teach_back_attempts_episode_idx
  ON teach_back_attempts(patient_id, episode_key, item_key);

-- Episode + content provenance on the existing projection row, so a legacy row
-- is distinguishable from one written by the new loop. NULL on legacy rows
-- means "unknown", which readers must render as unknown -- never reconstructed
-- and never counted as a baseline.
ALTER TABLE teach_back_results ADD COLUMN IF NOT EXISTS episode_key varchar(120);
ALTER TABLE teach_back_results ADD COLUMN IF NOT EXISTS rubric_version varchar(40);
ALTER TABLE teach_back_results ADD COLUMN IF NOT EXISTS content_version varchar(40);
-- Points at the attempt this projection reflects, so the card can show the
-- before/after pair behind a summary row.
ALTER TABLE teach_back_results ADD COLUMN IF NOT EXISTS latest_attempt_id uuid;
ALTER TABLE teach_back_results ADD COLUMN IF NOT EXISTS baseline_attempt_id uuid;
