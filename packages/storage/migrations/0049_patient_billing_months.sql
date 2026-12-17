-- CCM/RPM shadow-billing months (2026-07-07, from the Brock <> Royi Jul 1 call):
-- one row per patient per calendar month holding aggregated interactive
-- minutes, weight-reading days, the deterministic per-CPT readiness
-- evaluation (packages/storage/src/lib/ccm-requirements.ts), the
-- Epic-pasteable monthly note, and source linkage (call records /
-- transcripts / weight logs) for audit. SHADOW accounting only — the note is
-- a draft for biller review, never a claim. Additive + idempotent.

CREATE TABLE IF NOT EXISTS "patient_billing_months" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE cascade,
  "month" varchar(7) NOT NULL,
  "interactive_minutes" numeric(7,1) NOT NULL DEFAULT 0,
  "interactive_contacts" integer NOT NULL DEFAULT 0,
  "sms_touches" integer NOT NULL DEFAULT 0,
  "weight_reading_days" integer NOT NULL DEFAULT 0,
  "evaluation" jsonb NOT NULL,
  "ready_cpt_codes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "est_shadow_dollars" numeric(8,2) NOT NULL DEFAULT 0,
  "note" text NOT NULL,
  "sources" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "catalog_version" varchar(40) NOT NULL,
  "generated_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "patient_billing_months_patient_month_uq"
  ON "patient_billing_months" ("patient_id", "month");

CREATE INDEX IF NOT EXISTS "patient_billing_months_month_idx"
  ON "patient_billing_months" ("month");
