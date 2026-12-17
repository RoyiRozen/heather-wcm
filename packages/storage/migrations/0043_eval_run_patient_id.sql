-- Per-patient eval scoping.
-- Post-call evals already stash patientId inside metadata JSONB, but querying a
-- single patient's evals (for the patient-profile scorecard) needs a real,
-- indexable column. Additive and idempotent (safe to re-run).

ALTER TABLE "eval_runs" ADD COLUMN IF NOT EXISTS "patient_id" uuid;

CREATE INDEX IF NOT EXISTS "eval_runs_patient_id_idx" ON "eval_runs" ("patient_id");
