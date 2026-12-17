-- 0097 (2026-08-28): the RxNorm concept id for a medication on file.
--
-- CTP #3 Block 3.1. Resolved once at enrollment from the free NLM RxNav REST
-- API (no key, no cost) and cached here — NEVER looked up on a voice turn,
-- same posture as the DailyMed appearance lookup.
--
-- What it buys: matching a patient's medication to a clinician-signed guardrail
-- row when the names do not line up ("Entresto" on file vs
-- "sacubitril/valsartan" in the table), and letting Heather say both names back
-- the way Dr. Jawad asked — "Entresto, the one also called sacubitril-valsartan".
--
-- NULL is the normal state: RxNav is best-effort, and a null CUI just falls
-- back to name matching. Nothing waits on it.
--
-- Additive + idempotent.
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "rxnorm_cui" varchar(20);
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "rxnorm_resolved_at" timestamp;
