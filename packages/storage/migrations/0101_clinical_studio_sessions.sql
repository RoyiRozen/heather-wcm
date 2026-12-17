-- 0101 (2026-08-24): named review sessions for the Clinical Studio.
--
-- Until now "session" in the studio was a single implicit queue computed over
-- EVERY clinical_labels row in the database. Two clinicians reviewing on the
-- same day shared one progress bar, and there was no way to keep a
-- "med reconciliation pass" separate from a "blind set" pass.
--
-- A clinician can now hold several named sessions and switch between them.
-- Labels and review calls are stamped with the session that captured them, so
-- progress is counted per session instead of per corpus.
--
-- Existing rows keep a NULL studio_session_id: that is pre-session work (and
-- golden/offline imports, which belong to no sitting). Nothing is backfilled
-- into a fabricated session, and the judge pipeline is unaffected — it reads
-- labels, not sessions.
--
-- Additive + idempotent.

CREATE TABLE IF NOT EXISTS "clinical_studio_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "name" varchar(120) NOT NULL,
  "note" text,
  "status" varchar(20) DEFAULT 'active' NOT NULL,
  "rubric_version" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "clinical_studio_sessions_owner_idx"
  ON "clinical_studio_sessions" ("owner_user_id", "created_at");
CREATE INDEX IF NOT EXISTS "clinical_studio_sessions_status_idx"
  ON "clinical_studio_sessions" ("status", "created_at");

ALTER TABLE "clinical_labels"
  ADD COLUMN IF NOT EXISTS "studio_session_id" uuid;
ALTER TABLE "clinical_review_calls"
  ADD COLUMN IF NOT EXISTS "studio_session_id" uuid;

CREATE INDEX IF NOT EXISTS "clinical_labels_studio_session_idx"
  ON "clinical_labels" ("studio_session_id");
CREATE INDEX IF NOT EXISTS "clinical_review_calls_studio_session_idx"
  ON "clinical_review_calls" ("studio_session_id");
