-- Patient-reported resolution of an open escalation.
--
-- When a later call confirms the problem is fixed ("I picked up the amlodipine"),
-- the escalation should stop looking open. But Heather must not close it herself:
-- a care manager confirms. So this records a CLAIM against the escalation and
-- leaves `status` alone — the row stays unreviewed/reviewed until a human moves
-- it to 'resolved' through the existing review flow.
--
-- Deliberately not a new escalation_status value. Adding one would put a state in
-- the enum that every existing status filter, dashboard query, and SLA sweep
-- would have to learn about, and a half-updated consumer would make genuinely
-- open escalations disappear from someone's queue.

ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "patient_reported_resolved_at" timestamp;

ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "patient_reported_resolution_note" text;

-- Which call the patient said it on, so a care manager can go read the exchange
-- before confirming.
ALTER TABLE "escalations"
  ADD COLUMN IF NOT EXISTS "patient_reported_resolution_transcript_id" uuid
  REFERENCES "transcripts"("id") ON DELETE SET NULL;

-- The care-manager queue view: escalations a patient says are done but nobody has
-- confirmed yet.
CREATE INDEX IF NOT EXISTS "escalations_patient_reported_resolved_idx"
  ON "escalations" ("patient_id", "patient_reported_resolved_at")
  WHERE "patient_reported_resolved_at" IS NOT NULL AND "status" <> 'resolved';
