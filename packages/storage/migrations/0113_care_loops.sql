-- 0113 — Close the loop: care loops, EHR (FHIR R4) connections, payer audit
-- (FEATURE_CARE_LOOPS / FEATURE_EHR_FHIR / FEATURE_PRIOR_AUTH, all off).
--
-- ehr_connections: one FHIR server per org row. `private_key_env_name` holds the
--   NAME of an env var (never a key) and must match ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$.
-- patient_external_ids: FHIR id → MedComm patient. `patient_id` is NULL while the
--   person is not enrolled: EHR ingest never creates a patients row (every
--   patients row is a consented enrollment that other sweeps may contact).
-- ehr_encounters: one discharge per (connection, encounter) — the episode for
--   loops. `facts` is the mapped DischargeFacts (never a member id).
-- patient_coverages: coverage from the chart; member id, group number and
--   subscriber DOB are secret-box envelopes (PHI_FIELD_ENCRYPTION_KEY).
-- care_loops: one obligation per (episode_key, spec_key). `status` is written
--   only by packages/triage/src/care-loop-state.ts (edge matrix + CAS on version).
-- integration_calls: audit of every call to an outside system. No payloads —
--   vendor, operation, status, latency and a sha256 of the request only.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "ehr_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "label" varchar(120) NOT NULL,
  -- hapi_local | epic | oracle | smart_sandbox | fhir_generic
  "vendor" varchar(30) NOT NULL,
  "fhir_base_url" text NOT NULL,
  -- none | smart_backend
  "auth_mode" varchar(20) NOT NULL DEFAULT 'none',
  "client_id" varchar(200),
  "private_key_env_name" varchar(120)
    CHECK ("private_key_env_name" IS NULL OR "private_key_env_name" ~ '^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$'),
  "token_url" text,
  "scopes" text,
  -- off | export | fhir
  "write_mode" varchar(20) NOT NULL DEFAULT 'off',
  "discharge_doc_type_codes" jsonb NOT NULL DEFAULT '["18842-5"]'::jsonb,
  "poll_enabled" boolean NOT NULL DEFAULT false,
  "poll_interval_minutes" integer NOT NULL DEFAULT 15,
  "last_polled_at" timestamp,
  "poll_claimed_at" timestamp,
  -- active | paused | error
  "status" varchar(20) NOT NULL DEFAULT 'active',
  "last_error" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "ehr_connections_org_idx"
  ON "ehr_connections" ("organization_id", "status");

CREATE TABLE IF NOT EXISTS "patient_external_ids" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL until the person is enrolled through the normal enrollment flow.
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE CASCADE,
  "connection_id" uuid NOT NULL REFERENCES "ehr_connections"("id") ON DELETE CASCADE,
  "resource_type" varchar(40) NOT NULL,
  "external_id" varchar(200) NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "linked_at" timestamp
);

CREATE UNIQUE INDEX IF NOT EXISTS "patient_external_ids_conn_ext_idx"
  ON "patient_external_ids" ("connection_id", "resource_type", "external_id");
CREATE INDEX IF NOT EXISTS "patient_external_ids_patient_idx"
  ON "patient_external_ids" ("patient_id");

CREATE TABLE IF NOT EXISTS "ehr_encounters" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL while ingest_status = 'awaiting_enrollment'.
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE CASCADE,
  "connection_id" uuid NOT NULL REFERENCES "ehr_connections"("id") ON DELETE CASCADE,
  "patient_external_id" varchar(200) NOT NULL,
  "external_encounter_id" varchar(200) NOT NULL,
  -- inpatient | emergency | observation | other
  "encounter_class" varchar(20) NOT NULL DEFAULT 'other',
  "discharged_at" timestamp,
  "facility_label" varchar(200),
  "bundle_sha256" varchar(64),
  "facts" jsonb,
  -- awaiting_enrollment | ingested | skipped | error
  "ingest_status" varchar(30) NOT NULL DEFAULT 'awaiting_enrollment',
  "ingest_error" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "ehr_encounters_conn_enc_idx"
  ON "ehr_encounters" ("connection_id", "external_encounter_id");
CREATE INDEX IF NOT EXISTS "ehr_encounters_patient_idx"
  ON "ehr_encounters" ("patient_id");
CREATE INDEX IF NOT EXISTS "ehr_encounters_status_idx"
  ON "ehr_encounters" ("ingest_status", "created_at");

CREATE TABLE IF NOT EXISTS "patient_coverages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "ehr_encounter_id" uuid REFERENCES "ehr_encounters"("id") ON DELETE SET NULL,
  -- ehr_coverage | registration | care_team
  "source" varchar(30) NOT NULL,
  "external_coverage_id" varchar(200),
  "payer_name" varchar(200),
  "clearinghouse_payer_id" varchar(40),
  -- commercial | medicare | medicaid | uninsured | unsure
  "payer_class" varchar(20),
  "plan_label" varchar(200),
  "is_medicare_advantage" boolean,
  -- secret-box envelopes (PHI_FIELD_ENCRYPTION_KEY); never plaintext.
  "member_id_enc" text,
  "group_number_enc" text,
  "subscriber_dob_enc" text,
  "is_primary" boolean NOT NULL DEFAULT true,
  "period_end" date,
  "last_checked_at" timestamp,
  -- active | inactive | unknown
  "last_status" varchar(20) NOT NULL DEFAULT 'unknown',
  -- normalized booleans/amounts only; never a raw eligibility response.
  "benefits" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "patient_coverages_patient_idx"
  ON "patient_coverages" ("patient_id", "is_primary");
CREATE UNIQUE INDEX IF NOT EXISTS "patient_coverages_external_idx"
  ON "patient_coverages" ("patient_id", "external_coverage_id");

CREATE TABLE IF NOT EXISTS "care_loops" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "ehr_encounter_id" uuid REFERENCES "ehr_encounters"("id") ON DELETE SET NULL,
  "episode_key" varchar(200) NOT NULL,
  "spec_key" varchar(200) NOT NULL,
  "kind" varchar(40) NOT NULL,
  "title_key" varchar(80) NOT NULL,
  "title_params" jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- open | working | waiting_external | handed_off | closed_verified |
  -- closed_reported | waived | cancelled
  "status" varchar(30) NOT NULL DEFAULT 'open',
  -- heather | care_team | patient
  "owner" varchar(20) NOT NULL DEFAULT 'heather',
  "due_by" timestamp,
  "next_check_at" timestamp,
  -- ehr | discharge_summary | heather | care_team
  "source" varchar(30) NOT NULL,
  -- { resourceType, id } only
  "external_ref" jsonb,
  "followup_requirement_id" uuid,
  "medication_id" uuid,
  "coordinator_request_id" uuid,
  "depends_on_loop_id" uuid,
  "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- { verifiedBy, evidenceKey, at, refType, refId }
  "closure" jsonb,
  "patient_asks" integer NOT NULL DEFAULT 0,
  "reopen_count" integer NOT NULL DEFAULT 0,
  "attempts" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "version" integer NOT NULL DEFAULT 0,
  "handoff_action_id" uuid,
  "status_changed_at" timestamp NOT NULL DEFAULT now(),
  "closed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "care_loops_episode_spec_idx"
  ON "care_loops" ("episode_key", "spec_key");
CREATE INDEX IF NOT EXISTS "care_loops_patient_status_idx"
  ON "care_loops" ("patient_id", "status");
CREATE INDEX IF NOT EXISTS "care_loops_due_idx"
  ON "care_loops" ("status", "next_check_at");

CREATE TABLE IF NOT EXISTS "integration_calls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "at" timestamp NOT NULL DEFAULT now(),
  -- fhir | stedi | pas | fax
  "vendor" varchar(20) NOT NULL,
  "connection_id" uuid REFERENCES "ehr_connections"("id") ON DELETE SET NULL,
  "operation" varchar(80) NOT NULL,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL,
  "care_loop_id" uuid REFERENCES "care_loops"("id") ON DELETE SET NULL,
  "ok" boolean NOT NULL,
  "http_status" integer,
  "latency_ms" integer,
  "error_code" varchar(40),
  "correlation_id" varchar(80),
  "request_sha256" varchar(64)
);

CREATE INDEX IF NOT EXISTS "integration_calls_at_idx"
  ON "integration_calls" ("vendor", "at");
CREATE INDEX IF NOT EXISTS "integration_calls_patient_idx"
  ON "integration_calls" ("patient_id", "at");
