-- 0137 - /try tester: coached re-calls (FEATURE_TESTER_REPLY_RETRY, off by default).
--
-- After a tester call ends, the tester can have Heather call again with their
-- corrections (the versions of her lines they rated "Better" on that call).
-- A coached re-call is an EXTRA call: a tester_calls row with
-- coached_from_call_id set to the original call. It does not move the run's
-- stage, does not use one of the step's tries and has no questions. `coaching`
-- holds the corrections Heather was given, as they were when it was dialed.
-- Additive and idempotent; no backfill.

ALTER TABLE tester_calls ADD COLUMN IF NOT EXISTS coached_from_call_id uuid;
ALTER TABLE tester_calls ADD COLUMN IF NOT EXISTS coaching jsonb;

CREATE INDEX IF NOT EXISTS tester_calls_coached_idx ON tester_calls (coached_from_call_id);
CREATE INDEX IF NOT EXISTS tester_calls_patient_idx ON tester_calls (patient_id, created_at);
