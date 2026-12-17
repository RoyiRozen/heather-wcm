-- Fix schema/DB drift from the B2C commercial-foundations work: schema.ts added
-- patients.organizationId (nullable, no FK — see schema.ts line ~317) but
-- 0044_commercial_foundations.sql never added the column to `patients`, so any
-- drizzle SELECT on patients fails against a journal-migrated database.
-- Additive + idempotent.

ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "organization_id" uuid;
