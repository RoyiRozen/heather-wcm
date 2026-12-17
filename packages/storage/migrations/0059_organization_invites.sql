-- 0059: Organization email invites (doc 12 follow-up)
--
-- Admin adds an email that has no MedComm account yet → an invite row is
-- created and a sign-up email is sent. When that email registers (or next
-- logs in), pending invites are claimed into active organization_members
-- rows automatically.
--
-- Additive + idempotent, per migration conventions.

CREATE TABLE IF NOT EXISTS "organization_invites" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "email" varchar(255) NOT NULL,
  "role" varchar(20) NOT NULL DEFAULT 'clinician',
  "token" varchar(64) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  "invited_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "expires_at" timestamp NOT NULL,
  "accepted_at" timestamp,
  "accepted_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);

COMMENT ON COLUMN "organization_invites"."status" IS 'pending | accepted | revoked | expired';

CREATE UNIQUE INDEX IF NOT EXISTS "organization_invites_token_unique"
  ON "organization_invites" ("token");

-- One live invite per (org, email); re-inviting refreshes it.
CREATE UNIQUE INDEX IF NOT EXISTS "organization_invites_org_email_pending_unique"
  ON "organization_invites" ("organization_id", "email")
  WHERE "status" = 'pending';

CREATE INDEX IF NOT EXISTS "organization_invites_email_idx"
  ON "organization_invites" ("email");
