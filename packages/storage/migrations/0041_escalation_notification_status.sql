-- Escalation clinician-page delivery state.
-- Surfaces a silently-dropped on-call SMS: 'pending' until the send attempt
-- resolves, 'sent' on success, 'failed' when no clinician could be paged.
-- Additive and idempotent (safe to re-run).
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "notification_status" text NOT NULL DEFAULT 'pending';
