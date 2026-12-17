-- 0134: what a brand-new database was missing (found 2026-12-09 testing the WCM copy).
--
-- 0021_anchor_based_scheduling and 0022_add_care_management_note were never added
-- to meta/_journal.json, so drizzle never runs them. Our existing databases got them
-- by hand; a database built only by migrate.js (WCM's AWS database) did not, and the
-- every-minute scheduler query failed on "column patient_protocols.anchor_type does
-- not exist", so no scheduled call or text would ever go out. The 'immediate' value
-- of time_of_day (call-zero touchpoints) was never in any migration file at all.
--
-- Every statement is a no-op on a database that already has these, so this is safe
-- to run on production and on a fresh database alike. The value added to the type
-- is not used in this transaction.

-- From 0021_anchor_based_scheduling (the type is declared in schema.ts; the column
-- itself is varchar).
DO $$
BEGIN
  CREATE TYPE "anchor_type" AS ENUM ('manual', 'scheduled_visit', 'lab_order');
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_type" varchar(30) NOT NULL DEFAULT 'manual';
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_date" timestamp;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_confirmed" boolean NOT NULL DEFAULT false;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "anchor_confirmed_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
ALTER TABLE "patient_protocols" ADD COLUMN IF NOT EXISTS "trigger_source" varchar(100);

CREATE INDEX IF NOT EXISTS "idx_patient_protocols_anchor_type" ON "patient_protocols"("anchor_type");
CREATE INDEX IF NOT EXISTS "idx_patient_protocols_anchor_date" ON "patient_protocols"("anchor_date");

-- From 0022_add_care_management_note.
ALTER TABLE "interaction_checklists" ADD COLUMN IF NOT EXISTS "care_management_note" text;

-- 'immediate' is in schema.ts (timeOfDayEnum) and used by the call-zero touchpoint,
-- but no migration ever added it.
ALTER TYPE "time_of_day" ADD VALUE IF NOT EXISTS 'immediate';
