-- Drop the unique constraint on patients.phone to allow same phone number for multiple patients
-- Use case: Multiple family members/patients sharing a phone, or test scenarios

ALTER TABLE "patients" DROP CONSTRAINT IF EXISTS "patients_phone_unique";
