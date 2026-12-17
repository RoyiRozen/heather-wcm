-- ED knowledge bank (FEATURE_ED_KNOWLEDGE_BANK): one row per grounded answer,
-- deferral, content gap, or symptom assessment Heather made from Brock's bank.
--
-- Two jobs:
--   1. Provenance. Every clinical sentence Heather says on this path comes from
--      a retrieved entry; `source_ids` records exactly which, per turn.
--   2. The content-gap log. A question nothing answers (`outcome = 'content_gap'`,
--      or a deferred drug interaction) is the raw material for the ~100 common
--      questions Brock and the ED clinicians will write approved answers for.
--      `approved_answer` / `approved_by` hold that answer once written; it is
--      never served to a patient from here without a separate import.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS ed_knowledge_answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  -- Denormalized so the gap view never joins patients.
  organization_id UUID,
  transcript_id UUID,
  session_id VARCHAR(120),
  -- The ED episode this belongs to (comprehension episode key when known).
  episode_key VARCHAR(120),
  channel VARCHAR(10) NOT NULL,
  -- Which turn: the tool-call id (voice) or inbound message id (SMS).
  turn_ref VARCHAR(160),

  kind VARCHAR(20) NOT NULL DEFAULT 'question',          -- question | assessment
  question_text TEXT NOT NULL,
  conditions JSONB NOT NULL DEFAULT '[]'::jsonb,         -- knowledge-bank condition ids
  outcome VARCHAR(40) NOT NULL,                          -- answered | red_flag_first | content_gap | interaction_answered | interaction_deferred | medication_change_deferred | assessment_red | assessment_yellow | assessment_green | assessment_unclear
  source_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempted_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  red_flag_tier VARCHAR(10),
  red_flag_matches JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The model said the assessment questions were asked and denied this turn.
  red_flags_cleared BOOLEAN NOT NULL DEFAULT FALSE,
  classifier VARCHAR(80),
  kb_version VARCHAR(40) NOT NULL,

  -- Content-gap workflow (Brock + ED clinicians).
  gap_status VARCHAR(20),                                -- open | answered | dismissed (content gaps only)
  approved_answer TEXT,
  approved_by VARCHAR(120),
  approved_at TIMESTAMP,

  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ed_knowledge_answers_org_created_idx
  ON ed_knowledge_answers (organization_id, created_at);
CREATE INDEX IF NOT EXISTS ed_knowledge_answers_outcome_idx
  ON ed_knowledge_answers (outcome, created_at);
CREATE INDEX IF NOT EXISTS ed_knowledge_answers_patient_idx
  ON ed_knowledge_answers (patient_id, created_at);
