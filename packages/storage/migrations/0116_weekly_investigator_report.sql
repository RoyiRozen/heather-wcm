-- 0116 — Weekly investigator report (FEATURE_WEEKLY_INVESTIGATOR_REPORT, off).
--
-- study_investigators: the people at a site who get the weekly report
--   (Admin -> Investigators). E-mail is stored trimmed and lowercase; one
--   active row per (organization, email). Soft delete via is_active.
-- investigator_report_runs: one report per (organization, patient group, week).
--   The snapshot holds patient ids, initials and rule-checked summaries only;
--   names are looked up at render time (and only for the full_name label).
-- investigator_report_deliveries: one row per (run, email), claimed before
--   sending so the cron route and the in-process scheduler never send twice.
--
-- ONE WRITER of run and delivery status:
--   apps/api/src/reporting/investigator-report-sender.ts.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "study_investigators" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "name" varchar(120) NOT NULL,
  "email" varchar(254) NOT NULL,
  -- principal_investigator | co_investigator
  "role" varchar(30) NOT NULL,
  -- all | ed | ctp
  "patient_group" varchar(10) NOT NULL DEFAULT 'all',
  "receives_weekly_report" boolean NOT NULL DEFAULT true,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "updated_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "study_investigators_org_email_active_idx"
  ON "study_investigators" ("organization_id", "email") WHERE "is_active";
CREATE INDEX IF NOT EXISTS "study_investigators_org_active_idx"
  ON "study_investigators" ("organization_id", "is_active");

CREATE TABLE IF NOT EXISTS "investigator_report_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  -- all | ed | ctp
  "patient_group" varchar(10) NOT NULL,
  "week_start" timestamp NOT NULL,
  "week_end" timestamp NOT NULL,
  "timezone" varchar(50) NOT NULL,
  -- building | ready | held | sent | partly_sent | failed
  "status" varchar(20) NOT NULL DEFAULT 'building',
  -- baa_not_confirmed | no_domain_allowlist | all_recipients_skipped
  "held_reason" varchar(40),
  "snapshot" jsonb,
  "patient_count" integer NOT NULL DEFAULT 0,
  "claimed_at" timestamp,
  "built_at" timestamp,
  "sent_at" timestamp,
  -- short, never PHI
  "error" varchar(300),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "investigator_report_runs_org_group_week_idx"
  ON "investigator_report_runs" ("organization_id", "patient_group", "week_start");

CREATE TABLE IF NOT EXISTS "investigator_report_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "run_id" uuid NOT NULL REFERENCES "investigator_report_runs"("id") ON DELETE CASCADE,
  "investigator_id" uuid REFERENCES "study_investigators"("id") ON DELETE SET NULL,
  -- copied at send time
  "email" varchar(254) NOT NULL,
  -- queued | sending | sent | failed | skipped
  "status" varchar(20) NOT NULL DEFAULT 'queued',
  "skip_reason" varchar(40),
  "attempts" integer NOT NULL DEFAULT 0,
  "provider_message_id" varchar(120),
  -- short, never PHI
  "error" varchar(300),
  "claimed_at" timestamp,
  "sent_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "investigator_report_deliveries_run_email_idx"
  ON "investigator_report_deliveries" ("run_id", "email");
