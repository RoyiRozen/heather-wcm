ALTER TABLE "patients"
  ADD COLUMN IF NOT EXISTS "email" varchar(255);

CREATE INDEX IF NOT EXISTS "patients_email_idx"
  ON "patients" ("email");

ALTER TYPE "channel" ADD VALUE IF NOT EXISTS 'email';

ALTER TABLE "messages"
  ADD COLUMN IF NOT EXISTS "subject" text,
  ADD COLUMN IF NOT EXISTS "provider_message_id" varchar(255),
  ADD COLUMN IF NOT EXISTS "sent_by_user_id" uuid,
  ADD COLUMN IF NOT EXISTS "sent_by_display" varchar(255),
  ADD COLUMN IF NOT EXISTS "recipient_address" varchar(255);
