-- Durable, append-only confirmations; never infer success from a referral/order.
CREATE TABLE IF NOT EXISTS patient_navigation_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  kind varchar(30) NOT NULL CHECK (kind IN ('appointment', 'medications', 'transportation', 'services', 'clinical_handoff')),
  revision integer NOT NULL CHECK (revision > 0),
  status varchar(20) NOT NULL CHECK (status IN ('not_started', 'in_progress', 'blocked', 'verified', 'not_needed')),
  owner text NOT NULL,
  details jsonb NOT NULL,
  evidence text NOT NULL,
  confirmed_at timestamp,
  next_step text NOT NULL,
  follow_up_at timestamp,
  recorded_by uuid NOT NULL,
  recorded_by_name text NOT NULL,
  recorded_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS patient_navigation_outcomes_revision_idx
  ON patient_navigation_outcomes(patient_id, kind, revision);
