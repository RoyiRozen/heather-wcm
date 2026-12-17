-- Judge-at-volume (CS8): the judge scores REAL patient calls, not just the
-- handful of heldout studio labels a clinician had time to sit through.
--
-- One row per (transcript, judge config) — the judge's verdicts on a
-- production conversation nobody labeled. This is what turns "5 reviewed
-- calls" into a corpus: the clinician spot-checks a sample instead of
-- listening to everything.
--
-- Deliberately NOT written into clinical_labels: those are HUMAN judgments and
-- the TRAIN/HELDOUT firewall depends on that meaning exactly one thing. A
-- model verdict in that table would eventually train the judge on its own
-- output. These rows can never build a judge prompt.

CREATE TABLE IF NOT EXISTS judge_production_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  transcript_id UUID NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  -- Denormalized so trend queries never join patients (which is also where a
  -- deleted patient would drop rows out of a historical trend).
  organization_id UUID,
  channel VARCHAR(10),

  -- What scored it. A verdict is only comparable to another verdict from the
  -- same rubric + judge + model, so all three are on the row.
  rubric_version INTEGER NOT NULL,
  judge_version INTEGER NOT NULL,
  model VARCHAR(100) NOT NULL,
  -- sha256 of the exact prompt. Two rows with different prompt hashes are not
  -- the same measurement, however equal their config numbers look.
  prompt_hash VARCHAR(64) NOT NULL,

  -- {dimension_key: verdict_value}, same shape as clinical_labels.verdicts.
  verdicts JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Dimensions the judge declined or returned off-menu values for.
  unscored_dimensions JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- Sampling bookkeeping: why this transcript was picked, so a trend can say
  -- whether it is a census or a sample.
  selection_reason VARCHAR(40) NOT NULL DEFAULT 'sampled',

  -- Spot-check loop. A clinician confirms or overrides the model's verdicts on
  -- a sample; agreement over these rows is the ONLY honest claim about how the
  -- judge performs in production (heldout studio labels measure scenarios).
  review_status VARCHAR(20) NOT NULL DEFAULT 'unreviewed',
  reviewed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMP,
  -- {dimension_key: verdict_value} the human set where they disagreed.
  reviewer_verdicts JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviewer_note TEXT,

  latency_ms INTEGER,
  error TEXT,

  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Re-scoring the same transcript under the same config is a no-op, so the
-- sweep can be re-run and the cron can overlap itself without duplicating.
CREATE UNIQUE INDEX IF NOT EXISTS judge_production_scores_transcript_config_idx
  ON judge_production_scores (transcript_id, judge_version, rubric_version, prompt_hash);

-- The trend query: per-org, per-dimension, over time.
CREATE INDEX IF NOT EXISTS judge_production_scores_org_created_idx
  ON judge_production_scores (organization_id, created_at DESC);

-- The spot-check queue.
CREATE INDEX IF NOT EXISTS judge_production_scores_review_idx
  ON judge_production_scores (review_status, created_at DESC);

CREATE INDEX IF NOT EXISTS judge_production_scores_patient_idx
  ON judge_production_scores (patient_id, created_at DESC);
