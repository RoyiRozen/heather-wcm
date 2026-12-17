-- 0128 - which mechanism raised an alert (2026-11-22, over-escalation quick fixes).
--
-- escalations.raised_by: one of EscalationSource in
-- packages/triage/src/escalation-detector.ts ('heather_tool', 'speech_net',
-- 'speech_net_review', 'sms_rubric', 'weight_tool', ...). Measurement only:
-- nothing routes, pages or dedups on it. NULL = not tagged (rows before this
-- migration, dev and simulator surfaces).
--
-- Additive + idempotent.

ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "raised_by" varchar(40);
