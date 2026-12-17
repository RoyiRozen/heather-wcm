-- 0082: medication access barrier / refill request (Block 10, 2026-08-18)
-- Structured "why wasn't it picked up" + "running low" on the medication row,
-- and a resolved-at that closes the next-call verification loop.
-- Additive and idempotent.
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "access_barrier_reason" varchar(40);
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "access_barrier_detail" text;
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "access_barrier_reported_at" timestamp;
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "refill_requested_at" timestamp;
ALTER TABLE "medications" ADD COLUMN IF NOT EXISTS "access_barrier_resolved_at" timestamp;
