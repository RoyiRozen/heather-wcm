-- Migration to add user authentication
-- Creates users table and links transcripts/calls to users

-- Create users table
CREATE TABLE IF NOT EXISTS "users" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "email" varchar(255) NOT NULL UNIQUE,
  "password_hash" varchar(255) NOT NULL,
  "name" varchar(100) NOT NULL,
  "role" varchar(50) DEFAULT 'case_manager',
  "created_at" timestamp DEFAULT now() NOT NULL,
  "last_login" timestamp
);

-- Add user_id to transcripts (track who created/viewed)
ALTER TABLE "transcripts" ADD COLUMN IF NOT EXISTS "created_by_user_id" uuid REFERENCES "users"("id");

-- Add user_id to call_records (track who initiated calls)
ALTER TABLE "call_records" ADD COLUMN IF NOT EXISTS "user_id" uuid REFERENCES "users"("id");

-- Add user_id to escalations (track who reviewed - complement to cm_reviewed_by)
ALTER TABLE "escalations" ADD COLUMN IF NOT EXISTS "reviewed_by_user_id" uuid REFERENCES "users"("id");

-- Create index for faster lookups
CREATE INDEX IF NOT EXISTS "idx_transcripts_created_by_user" ON "transcripts"("created_by_user_id");
CREATE INDEX IF NOT EXISTS "idx_call_records_user" ON "call_records"("user_id");
CREATE INDEX IF NOT EXISTS "idx_escalations_reviewed_by_user" ON "escalations"("reviewed_by_user_id");

