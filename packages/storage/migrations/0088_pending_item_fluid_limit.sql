-- 0088 (2026-08-20): pending-item type for confirming a patient-stated fluid
-- limit against the chart (4.3 — the patient's stated goal is recorded as
-- patient-reported; the care team verifies it). Additive + idempotent.
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'confirm_fluid_limit';
