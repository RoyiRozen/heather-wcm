-- Widen patients.status from varchar(50) to varchar(200)
-- Protocol template names can exceed 50 characters (e.g. 71 chars),
-- causing silent INSERT failures when setting patient status after assignment.
ALTER TABLE patients ALTER COLUMN status TYPE varchar(200);
