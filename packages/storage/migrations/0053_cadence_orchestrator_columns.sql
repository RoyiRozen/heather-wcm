-- Cadence orchestrator apply/revert audit fields. Additive + idempotent.

ALTER TABLE "cadence_recommendations"
  ADD COLUMN IF NOT EXISTS "applied_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "applied_action" text,
  ADD COLUMN IF NOT EXISTS "previous_scheduled_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "reverted_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "reverted_by_user_id" uuid,
  ADD COLUMN IF NOT EXISTS "revert_note" text;

CREATE INDEX IF NOT EXISTS "cadence_recommendations_status_applied_idx"
  ON "cadence_recommendations" ("status", "applied_at");
