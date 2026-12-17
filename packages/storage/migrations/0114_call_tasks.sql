-- 0114 — Live task checklist (FEATURE_CALL_TASK_CHECKLIST, off).
--
-- call_tasks: one row per task Heather branched into on a call (an alert, a
--   logged weight, the next call scheduled, a discharge-plan update), keyed
--   (session_id, task_key). Written only by apps/api/src/lib/call-tasks/tracker.ts,
--   and only when `version` is higher than the stored one (out-of-order
--   fire-and-forget writes cannot move a row backwards).
--   No free text: label/status come from fixed tables; `detail` is a short,
--   capped item name. Tool arguments and results are never stored.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "call_tasks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "session_id" varchar(120) NOT NULL,
  -- voice | web
  "channel" varchar(10) NOT NULL,
  "task_key" varchar(80) NOT NULL,
  "tool_name" varchar(80) NOT NULL,
  "label" varchar(120) NOT NULL,
  "detail" varchar(160),
  -- pending | done | failed
  "status" varchar(20) NOT NULL,
  "reason" varchar(40) NOT NULL,
  "level" varchar(20),
  "attempts" integer NOT NULL DEFAULT 1,
  "failures" integer NOT NULL DEFAULT 0,
  "ref_type" varchar(40),
  "ref_id" uuid,
  "version" integer NOT NULL DEFAULT 1,
  "started_at" timestamp NOT NULL DEFAULT now(),
  "finished_at" timestamp,
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "call_tasks_session_task_idx" ON "call_tasks" ("session_id", "task_key");
CREATE INDEX IF NOT EXISTS "call_tasks_patient_started_idx" ON "call_tasks" ("patient_id", "started_at");
