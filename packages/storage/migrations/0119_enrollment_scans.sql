-- 0119 - Enrollment scan: the nurse photographs the discharge papers on the
-- enrollment page (ENROLLMENT_SCAN kill switch, on by default).
--
-- enrollment_scans: one row per set of photos a staff member takes for one
--   enrollment. Holds the joined page text and the checked extraction until the
--   scan is attached to the new patient, discarded, or 12 hours old; then those
--   columns are set to NULL. Never holds an image.
-- enrollment_scan_pages: one row per page photo (status, quality, read text).
--   The text is cleared together with the scan's text.
--
-- Written only by packages/triage/src/enrollment-scan/state.ts.
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "enrollment_scans" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "created_by_user_id" uuid NOT NULL,
  "organization_id" uuid,
  "status" varchar(16) NOT NULL DEFAULT 'open',
  "version" integer NOT NULL DEFAULT 1,
  "source" varchar(16) NOT NULL DEFAULT 'camera',
  "combined_text" text,
  "truncated" boolean NOT NULL DEFAULT false,
  "parsed" jsonb,
  "result" jsonb,
  "models" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "error_code" varchar(40),
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL,
  "extracting_started_at" timestamp,
  "extracted_at" timestamp,
  "attaching_started_at" timestamp,
  "attached_at" timestamp,
  "closed_at" timestamp,
  "phi_cleared_at" timestamp,
  "expires_at" timestamp NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "enrollment_scans_expiry_idx"
  ON "enrollment_scans" ("expires_at")
  WHERE "status" IN ('open', 'extracting', 'extracted', 'failed', 'attaching');
CREATE INDEX IF NOT EXISTS "enrollment_scans_creator_idx"
  ON "enrollment_scans" ("created_by_user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "enrollment_scan_pages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "scan_id" uuid NOT NULL REFERENCES "enrollment_scans"("id") ON DELETE CASCADE,
  "client_page_id" varchar(64) NOT NULL,
  "position" integer NOT NULL,
  "status" varchar(16) NOT NULL DEFAULT 'reading',
  "is_paperwork" boolean,
  "legibility" varchar(20),
  "issues" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "text" text,
  "error_code" varchar(40),
  "content_type" varchar(40),
  "byte_size" integer,
  "sha256" varchar(64),
  "read_model" varchar(80),
  "read_started_at" timestamp,
  "read_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "enrollment_scan_pages_client_uq" UNIQUE ("scan_id", "client_page_id")
);

CREATE INDEX IF NOT EXISTS "enrollment_scan_pages_scan_idx"
  ON "enrollment_scan_pages" ("scan_id", "position");
CREATE INDEX IF NOT EXISTS "enrollment_scan_pages_reading_idx"
  ON "enrollment_scan_pages" ("read_started_at")
  WHERE "status" = 'reading';
