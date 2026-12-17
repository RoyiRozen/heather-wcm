-- Day-level rollup of a patient's calls.
--
-- Continuity notes are stored one row per CALL (0065). A day can hold several of
-- them — the scheduled check-in, its retries, and any callback the patient asked
-- for — so the test lab's "Day X" card could only ever show one of them and the
-- rest of the day was invisible. This table holds the note for the whole DAY,
-- written once the day is CLOSED: either it is over, or the per-day call cap has
-- been reached and no further call can land on it.
--
-- `effective_day` records which day a call note belongs to instead of deriving it
-- from generated_at. The test lab runs a whole protocol inside one wall-clock hour
-- under a simulated clock, so Day 0 and Day 7 are written minutes apart in real
-- time; the day has to be captured at write time from the patient's effective
-- clock. Stored as YYYY-MM-DD text rather than `date` so the key survives the
-- driver's date parsing unchanged in both directions.

ALTER TABLE patient_call_summaries
  ADD COLUMN IF NOT EXISTS effective_day varchar(10);

UPDATE patient_call_summaries
   SET effective_day = to_char(generated_at, 'YYYY-MM-DD')
 WHERE effective_day IS NULL;

CREATE INDEX IF NOT EXISTS patient_call_summaries_patient_effective_day_idx
  ON patient_call_summaries (patient_id, effective_day);

CREATE TABLE IF NOT EXISTS patient_day_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  -- YYYY-MM-DD in the patient's effective clock, matching patient_call_summaries.effective_day.
  day varchar(10) NOT NULL,
  -- Day number against the care protocol's start, when the patient has one.
  protocol_day integer,
  summary text NOT NULL,
  structured jsonb,
  -- How many call notes the rollup was built from. A later call on the same day
  -- (possible when the day closed only because the cap was reached and a slot was
  -- later cancelled) makes the stored rollup stale, and this is how that is seen.
  call_count integer NOT NULL DEFAULT 0,
  -- 'day_over' | 'call_limit'
  closed_reason varchar(20) NOT NULL,
  model varchar(80),
  generated_at timestamp NOT NULL DEFAULT now(),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS patient_day_summaries_patient_day_idx
  ON patient_day_summaries (patient_id, day);
