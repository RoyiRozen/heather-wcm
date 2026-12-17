-- 0096 (2026-08-25): two care-team item types from the Aug 21 CTP session.
--
-- CTP #3 Block 2.4.
--
-- supplies_missing — Jeanette: "They didn't give me all the equipment that I
-- needed." Kay: "Supplies can be anything from a commode to a walker to
-- oxygen... She left it very generic. But that could have been oxygen." The
-- generic answer is the problem; the item carries the itemised list.
--
-- discharge_instruction_confusion — Jeanette: "They told me to stop some meds
-- and restart other meds... I'm feeling confused and overwhelmed." Heather
-- acknowledged and moved on. The item records what the patient believes, in
-- their words, for reconciliation — Heather never tells them what to take.
--
-- Additive + idempotent.
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'supplies_missing';
ALTER TYPE "pending_item_type" ADD VALUE IF NOT EXISTS 'discharge_instruction_confusion';
