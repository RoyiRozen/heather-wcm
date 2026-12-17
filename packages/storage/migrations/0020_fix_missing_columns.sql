-- Fix missing columns that might be causing 500 errors
-- This is a safety migration that adds columns if they don't exist

-- Add status column to escalations if missing
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns 
                   WHERE table_name = 'escalations' AND column_name = 'status') THEN
        -- First create the enum type if it doesn't exist
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'escalation_status') THEN
            CREATE TYPE escalation_status AS ENUM('unreviewed', 'reviewed', 'resolved');
        END IF;
        ALTER TABLE escalations ADD COLUMN status escalation_status DEFAULT 'unreviewed' NOT NULL;
    END IF;
END $$;

-- Add status column to patients if missing
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns 
                   WHERE table_name = 'patients' AND column_name = 'status') THEN
        ALTER TABLE patients ADD COLUMN status varchar(50);
    END IF;
END $$;

-- Add last_status_update column to patients if missing
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns 
                   WHERE table_name = 'patients' AND column_name = 'last_status_update') THEN
        ALTER TABLE patients ADD COLUMN last_status_update timestamp;
    END IF;
END $$;

-- Add onboarding_status column to patients if missing
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns 
                   WHERE table_name = 'patients' AND column_name = 'onboarding_status') THEN
        -- First create the enum type if it doesn't exist
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'onboarding_status') THEN
            CREATE TYPE onboarding_status AS ENUM('not_started', 'in_progress', 'completed', 'failed');
        END IF;
        ALTER TABLE patients ADD COLUMN onboarding_status onboarding_status DEFAULT 'not_started';
    END IF;
END $$;
