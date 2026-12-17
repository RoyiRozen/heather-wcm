-- Migration: Remove unique constraint from patients.phone
-- This allows multiple patients to share the same phone number
-- (useful for testing with your own phone number or families sharing a phone)

-- Drop the unique constraint on the phone column
ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_phone_unique;
ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_phone_key;

-- Also check for any unique index that might have been created
DROP INDEX IF EXISTS patients_phone_unique;
DROP INDEX IF EXISTS patients_phone_key;

-- Verify the constraint is removed (this just shows the table structure)
-- SELECT constraint_name FROM information_schema.table_constraints WHERE table_name = 'patients' AND constraint_type = 'UNIQUE';
