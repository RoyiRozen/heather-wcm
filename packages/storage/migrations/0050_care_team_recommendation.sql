-- Care-team recommendation on post-call status summaries (CTP pilot, Jul 2026):
-- the post-call summary pass may produce a short recommendation addressed to
-- the care team ("I recommend calling this patient more often because ...").
-- Display-only for humans on the dashboard — it is never fed into future call
-- agendas or prompts. Additive + idempotent.

ALTER TABLE "patient_status_summary_runs"
  ADD COLUMN IF NOT EXISTS "care_team_recommendation" text;
