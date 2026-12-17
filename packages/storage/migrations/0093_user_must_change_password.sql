-- 0093 (2026-08-23): a clinician account created by an admin starts with a
-- generated temporary password that must be replaced on first login.
--
-- CTP #3 Block 1.5. Seen on screen Aug 21: demo accounts whose username and
-- password were the same word, on a system weeks away from real patient data.
-- `npm run account:create` sets this true; the account is expected to change
-- the password before it is used for anything clinical.
--
-- Additive + idempotent. Existing accounts default to false and are unaffected.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "must_change_password" boolean NOT NULL DEFAULT false;
