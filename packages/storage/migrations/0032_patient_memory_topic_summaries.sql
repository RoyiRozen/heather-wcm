DO $$
BEGIN
  CREATE TYPE patient_memory_topic AS ENUM (
    'communication_preferences',
    'household_and_support',
    'symptom_baseline_and_trends',
    'medications_and_adherence',
    'barriers_and_social_determinants',
    'goals_motivators_and_health_beliefs',
    'recent_events_and_open_loops'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS patient_memory_topic_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  patient_id uuid NOT NULL REFERENCES patients(id),
  topic patient_memory_topic NOT NULL,
  summary text NOT NULL,
  bullet_points jsonb NOT NULL DEFAULT '[]'::jsonb,
  salience integer NOT NULL DEFAULT 0,
  confidence numeric(3, 2) NOT NULL DEFAULT 0.50,
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  covered_through_updated_at timestamp NOT NULL,
  generated_by_model varchar(100) NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS patient_memory_topic_summaries_patient_id_idx
ON patient_memory_topic_summaries(patient_id);

CREATE INDEX IF NOT EXISTS patient_memory_topic_summaries_salience_idx
ON patient_memory_topic_summaries(patient_id, salience);

CREATE UNIQUE INDEX IF NOT EXISTS patient_memory_topic_summaries_patient_topic_uidx
ON patient_memory_topic_summaries(patient_id, topic);
