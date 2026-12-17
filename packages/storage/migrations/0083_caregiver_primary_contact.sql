-- 0083: caregiver as primary contact (Block 11, 2026-08-18). Additive, idempotent.
ALTER TABLE "escalation_targets" ADD COLUMN IF NOT EXISTS "is_primary_contact" boolean NOT NULL DEFAULT false;
ALTER TABLE "escalation_targets" ADD COLUMN IF NOT EXISTS "relationship_to_patient" varchar(20);
ALTER TABLE "escalation_targets" ADD COLUMN IF NOT EXISTS "primary_contact_consent_at" timestamp;
-- At most ONE active primary contact per patient.
CREATE UNIQUE INDEX IF NOT EXISTS "escalation_targets_one_primary_per_patient"
  ON "escalation_targets" ("patient_id")
  WHERE "is_primary_contact" AND "active";
-- Who the call was actually placed to, so answers can be marked caregiver-reported.
ALTER TABLE "streaming_sessions" ADD COLUMN IF NOT EXISTS "contacted_role" varchar(20) DEFAULT 'patient';
ALTER TABLE "streaming_sessions" ADD COLUMN IF NOT EXISTS "contacted_target_id" uuid;
