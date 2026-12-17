-- Migration: Add Terms of Use consent tracking to users table
-- Stores user consent confirmation and timestamp for audit/compliance

-- Add terms consent columns to users table
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP;

-- Add index for querying users by terms acceptance status
CREATE INDEX IF NOT EXISTS idx_users_terms_accepted ON users(terms_accepted);

COMMENT ON COLUMN users.terms_accepted IS 'Whether user accepted Terms of Use during registration';
COMMENT ON COLUMN users.terms_accepted_at IS 'Timestamp when user accepted Terms of Use';
