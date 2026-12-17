-- 0070: Escalation notification log (SLA cadence V2)
--
-- Protocol Aim 2 commits to clinician response within 15 min / 1 hr / 12 hr for
-- Priority 1/2/3, and both pilot agreements hold us to re-notifying until an
-- escalation is acknowledged. Today `escalations.repaged_at` is a single
-- timestamp, so at most ONE re-page can ever happen and only for P1 — there is
-- no way to express "every 10 min x3, then advance a tier", and no audit trail
-- of who was paged when.
--
-- This table is that trail: one row per notification ATTEMPT against an
-- escalation. The SLA sweep reads it (count + last sent_at per escalation) to
-- decide whether another notification is due, and writes the claim row BEFORE
-- sending so concurrent sweeps can't double-page (first writer wins on the
-- partial unique index below).
--
-- `escalations.repaged_at` is deliberately kept: the pre-V2 one-shot sweep
-- still writes it when ESCALATION_SLA_CADENCE_V2 is off, and the dashboard
-- reads it. Nothing here replaces it.
--
-- Additive + idempotent, per migration conventions.

CREATE TABLE IF NOT EXISTS "escalation_notifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "escalation_id" uuid NOT NULL REFERENCES "escalations"("id") ON DELETE CASCADE,
  "sent_at" timestamp NOT NULL DEFAULT now(),
  -- How the clinician was reached. 'dashboard' records a notice that never left
  -- the app (YELLOW courtesy notices), so the log is a complete picture.
  "channel" varchar(16) NOT NULL,
  -- Which paging tier was targeted (0 = primary on-call). Tier advance on an
  -- exhausted P1 cadence increments this.
  "tier" integer NOT NULL DEFAULT 0,
  -- Human-readable summary of who was paged ("2 recipients: Nadine J., Brock S.")
  -- rather than FKs — the roster is config, not a table we can safely reference.
  "recipient_summary" text,
  "delivery_status" varchar(16) NOT NULL DEFAULT 'pending',
  -- initial      = the page sent at escalation creation
  -- renotify     = a repeat page on the same tier because nobody acknowledged
  -- tier_advance = the cadence exhausted this tier and moved to the next one
  "kind" varchar(16) NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);

-- The sweep's hot query: "how many notifications does this escalation have and
-- when was the last one?" Ordering by sent_at makes that an index-only walk.
CREATE INDEX IF NOT EXISTS "escalation_notifications_escalation_sent_idx"
  ON "escalation_notifications" ("escalation_id","sent_at");

-- Idempotent claim: two sweep instances racing on the same escalation both try
-- to insert the same (escalation, kind, sequence) row; the loser's insert
-- conflicts and it skips. `sequence` is the 0-based attempt number the sweep
-- computes from the existing row count.
ALTER TABLE "escalation_notifications"
  ADD COLUMN IF NOT EXISTS "sequence" integer NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS "escalation_notifications_claim_idx"
  ON "escalation_notifications" ("escalation_id","sequence");
