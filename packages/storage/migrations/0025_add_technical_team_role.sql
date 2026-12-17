-- Migration: Add technical_team to professional_role enum
-- Also adds profile completion endpoint support

-- Add technical_team to the professional_role enum
DO $$ BEGIN
    ALTER TYPE professional_role ADD VALUE IF NOT EXISTS 'technical_team';
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

COMMENT ON TYPE professional_role IS 'User professional roles: physician, resident, care_manager, technical_team, or other';
