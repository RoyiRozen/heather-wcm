-- Brock-call plan (2026-09-22), Waves 2–3. Additive and idempotent. Extends the
-- existing ledgers rather than adding parallel ones:
--
-- 1. teach_back_attempts (0107) becomes the teach-back v2 record
--    (FEATURE_ED_TEACHBACK_V2): one row per topic per stage. pre = 'baseline',
--    post = 'reassessment' (attempt 2 = the one re-teach), later re-checks on
--    follow-up calls = 'retention'. The 0–3 score sits beside the existing
--    categorical outcome; a clinician override is kept NEXT TO the model score,
--    never over it — the difference is the eval data.
-- 2. followup_requirements (0105) gains where/phone/last-checked so it can be
--    the plan's FollowUpItem tracker (new requirement types are varchar values,
--    no DDL needed).
-- 3. heather_actions (0105) gains the billing-ready activity fields (actor
--    type, activity type, start/stop, linked turns, consent). No billing logic.
-- 4. ed_episode_closures: the human-reviewed note written when an ED episode
--    closes (one-click approve in the dashboard queue).

-- 1 ── teach-back v2 on the attempt ledger ──────────────────────────────────
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS topic VARCHAR(40);
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS score SMALLINT;
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS evidence_turn_refs JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS scorer_kind VARCHAR(12) NOT NULL DEFAULT 'model';
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS clinician_score SMALLINT;
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS clinician_scored_by VARCHAR(120);
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS clinician_scored_at TIMESTAMP;
ALTER TABLE teach_back_attempts ADD COLUMN IF NOT EXISTS clinician_note TEXT;

DO $$ BEGIN
  ALTER TABLE teach_back_attempts ADD CONSTRAINT teach_back_attempts_score_range CHECK (score IS NULL OR score BETWEEN 0 AND 3);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE teach_back_attempts ADD CONSTRAINT teach_back_attempts_clinician_score_range CHECK (clinician_score IS NULL OR clinician_score BETWEEN 0 AND 3);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS teach_back_attempts_episode_topic_idx
  ON teach_back_attempts (patient_id, episode_key, topic, created_at);

-- 2 ── follow-up tracker fields ──────────────────────────────────────────────
ALTER TABLE followup_requirements ADD COLUMN IF NOT EXISTS location VARCHAR(200);
ALTER TABLE followup_requirements ADD COLUMN IF NOT EXISTS phone VARCHAR(40);
ALTER TABLE followup_requirements ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMP;

-- 3 ── billing-ready activity fields on the action ledger ────────────────────
ALTER TABLE heather_actions ADD COLUMN IF NOT EXISTS actor_type VARCHAR(8);
ALTER TABLE heather_actions ADD COLUMN IF NOT EXISTS activity_type VARCHAR(30);
ALTER TABLE heather_actions ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;
ALTER TABLE heather_actions ADD COLUMN IF NOT EXISTS ended_at TIMESTAMP;
ALTER TABLE heather_actions ADD COLUMN IF NOT EXISTS linked_turn_refs JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE heather_actions ADD COLUMN IF NOT EXISTS consent_flags JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 4 ── episode closure notes (human review queue) ────────────────────────────
CREATE TABLE IF NOT EXISTS ed_episode_closures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  organization_id UUID,
  episode_key VARCHAR(120) NOT NULL,
  -- contacts made, questions asked + answers, final symptom status, final gap
  -- profile, follow-up status, reason for closing — see ed-episode-closure.ts.
  note JSONB NOT NULL,
  reason VARCHAR(40) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending_review',   -- pending_review | approved | returned
  reviewed_by_user_id UUID,
  reviewed_at TIMESTAMP,
  reviewer_note TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ed_episode_closures_episode_idx
  ON ed_episode_closures (patient_id, episode_key);
CREATE INDEX IF NOT EXISTS ed_episode_closures_status_idx
  ON ed_episode_closures (status, created_at);

-- 5 ── symptom trend on an assessment (drives the adaptive cadence) ──────────
ALTER TABLE ed_knowledge_answers ADD COLUMN IF NOT EXISTS symptom_trend VARCHAR(10);   -- WORSE | SAME | BETTER | RESOLVED
