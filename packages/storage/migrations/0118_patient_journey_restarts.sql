-- 0118 — Restart patient journey (admin only, no flag).
--
-- patient_journey_restarts: one audit row each time an admin pressed
--   "Restart journey" on a patient profile. The patient is put back to "just
--   enrolled": the protocol is reassigned from that moment, every other
--   active/paused protocol is cancelled, open alerts and the care-team tasks
--   linked to them are closed and open verification loops are withdrawn.
--   Nothing is deleted; this row records what was closed (ids only).
--   Written only by apps/api/src/lib/restart-journey.ts.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "patient_journey_restarts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "restarted_by_user_id" uuid,
  "restarted_by_name" varchar(150),
  "reason" text,
  "template_id" uuid,
  "old_protocol_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "new_protocol_id" uuid,
  "closed_escalation_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "closed_pending_item_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "withdrawn_verification_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "patient_journey_restarts_patient_created_idx"
  ON "patient_journey_restarts" ("patient_id", "created_at" DESC);
