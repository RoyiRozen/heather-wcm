-- 0076: WCM ED pilot — diagnosis routing, department scoping, teach-back results
--
-- The ED pilot runs as a SECOND protocol lane beside CTP, never replacing it.
-- Three additive pieces:
--
-- 1. patients.ed_diagnosis — which of the three study diagnoses this patient was
--    discharged with (abdominal pain w/ normal workup, chest pain w/ normal
--    workup, infection on antibiotics). Drives which clinical module is appended
--    to the ED stage prompts. varchar(40), NOT a pg enum, deliberately: a fourth
--    diagnosis must be a code change, not an ALTER TYPE (house precedent —
--    see 0073's discharge_directive). NULL = no module, generic ED prompts only.
--
-- 2. users.department — 'ctp' | 'ed' | NULL. Powers the lightweight access gate
--    that shows an ED research assistant only the ED protocols and a CTP care
--    manager only the CTP ones. NULL = unscoped/legacy (sees everything, which
--    is every existing user, so this column changes nothing until it is set).
--    varchar(20) for the same reason as above. The full org-parent hierarchy
--    (wcm-ed / wcm-ctp) is a later wave; this is the pilot's actual access rule.
--
-- 3. teach_back_results — one row per teach-back item per call. This is the
--    study's primary process outcome (share of REQUIRED items the patient could
--    say back correctly), so it is a real table rather than something parsed
--    back out of transcripts later.
--
--    UNIQUE (transcript_id, item_key) is load-bearing: the model can call
--    log_teach_back_result twice for the same item (e.g. after a re-teach), and
--    the repository upserts on this key so the final outcome wins instead of
--    double-counting. patient_id is indexed because the profile card and the
--    "what did they miss last time" prompt read by patient.
--
--    transcript_id is SET NULL on delete (matching clinician_feedback in 0068):
--    the Test Lab's clear-history flow deletes transcripts, and a comprehension
--    result must survive that reset. It is nullable for the same reason.
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS ed_diagnosis varchar(40);

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS department varchar(20);

CREATE TABLE IF NOT EXISTS "teach_back_results" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "item_key" varchar(60) NOT NULL,
  "diagnosis" varchar(40),
  "outcome" varchar(12) NOT NULL,
  "attempts" integer NOT NULL,
  "re_taught" boolean NOT NULL,
  "patient_words" text,
  "missing_concepts" jsonb,
  "phase" varchar(20),
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "teach_back_results_transcript_item_idx"
  ON "teach_back_results" ("transcript_id","item_key");
CREATE INDEX IF NOT EXISTS "teach_back_results_patient_created_idx"
  ON "teach_back_results" ("patient_id","created_at");
