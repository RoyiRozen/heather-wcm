-- 0089 (2026-08-21): care-team approval item for a medication the patient
-- reported taking that is not on their list ("patient reported they're taking
-- {X} — should we add it on file?"). The dashboard's ✓ approves it onto the
-- medication list. Additive + idempotent.
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'add_medication';
