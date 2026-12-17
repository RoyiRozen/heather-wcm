-- 0080: Consumer Heather — phone verification codes for the phone-first signup
--       (Consumer Heather execution plan, 2026-08-17 — Wave 1 / Commit 1.1).
--
-- One NEW table. The consumer funnel is phone-first: /api/consumer/phone texts a
-- 6-digit code, /api/consumer/verify checks it and only then creates the user,
-- individual org, patient, consents and enrollment. Until verified, the only
-- thing we hold is this row: the phone, an HMAC of the code (never the code),
-- the first name + selected "handles" from the funnel, an attempt counter and a
-- 10-minute expiry. Verifying the code doubles as TCPA proof-of-possession.
--
-- Nothing reads or writes it unless FEATURE_CONSUMER_AGENT is on.
-- Additive + idempotent, per migration conventions.

CREATE TABLE IF NOT EXISTS "consumer_phone_verifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  -- E.164, e.g. +12125550100
  "phone" varchar(20) NOT NULL,
  -- HMAC-SHA256(code) — the plaintext code is only ever in the SMS.
  "code_hash" varchar(64) NOT NULL,
  "first_name" varchar(80) NOT NULL,
  -- Selected medical-action chips + free text from the funnel, e.g.
  -- {"handles": ["appointments_referrals"], "freeText": "..."}
  "funnel" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "attempts" integer NOT NULL DEFAULT 0,
  "expires_at" timestamp NOT NULL,
  "verified_at" timestamp,
  "consumed_at" timestamp,
  "ip_address" varchar(64),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

-- Latest live code per phone.
CREATE INDEX IF NOT EXISTS "consumer_phone_verifications_phone_created_idx"
  ON "consumer_phone_verifications" ("phone", "created_at");

-- Cleanup / rate-limit sweeps.
CREATE INDEX IF NOT EXISTS "consumer_phone_verifications_expires_idx"
  ON "consumer_phone_verifications" ("expires_at");
