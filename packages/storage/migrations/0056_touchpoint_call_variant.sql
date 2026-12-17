-- 0056: HF cascade call variants (doc 11 §3a / PR-1)
--
-- protocol_touchpoints.call_variant: variant module key injected into the
-- call's behavioral/coaching instructions (onboarding, fill_check, teach_back,
-- appointment_support, gdmt_check, med_change_safety, recheck, graduation).
-- Null = base staged agenda only. Kept a varchar (not an enum) so new variant
-- modules don't need a migration.
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE "protocol_touchpoints" ADD COLUMN IF NOT EXISTS "call_variant" varchar(40);
