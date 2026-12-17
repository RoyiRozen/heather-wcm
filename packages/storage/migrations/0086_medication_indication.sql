-- 0086 (2026-08-20): per-medication indication ("we started you on furosemide
-- for the fluid" — Dr. Jawad's Aug 19 content ask). Additive + idempotent.
-- indication_source: 'discharge_summary' | 'clinician' | 'curated'.
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "indication" text;
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "indication_source" varchar(30);
