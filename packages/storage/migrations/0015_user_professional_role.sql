-- Migration: Add professional role to users table
-- This enables role-based playground differentiation

-- Create professional role enum
DO $$ BEGIN
    CREATE TYPE professional_role AS ENUM ('physician', 'resident', 'care_manager', 'other');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- Add professional role columns to users table
ALTER TABLE users ADD COLUMN IF NOT EXISTS professional_role professional_role DEFAULT 'care_manager';
ALTER TABLE users ADD COLUMN IF NOT EXISTS professional_role_other VARCHAR(100);

-- Add index for querying by professional role
CREATE INDEX IF NOT EXISTS idx_users_professional_role ON users(professional_role);

COMMENT ON COLUMN users.professional_role IS 'User professional role: physician, resident, care_manager, or other';
COMMENT ON COLUMN users.professional_role_other IS 'Custom role description when professional_role is other';
