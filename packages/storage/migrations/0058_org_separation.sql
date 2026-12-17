-- 0058: Organization separation (doc 12 PR-A)
--
-- 1. organizations: slug (canonical identifier for seeds/config), product
--    branding (brand_name, logo_url), is_active.
-- 2. protocol_templates.organization_id: NULL = global preset visible to all
--    orgs; non-NULL = that org's own protocol.
-- 3. Backfill slugs from the legacy system_settings JSON mapping
--    ('organization_slug:<slug>' -> org id) so existing orgs (wcm-ctp) keep
--    their identity without a manual step.
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "slug" varchar(80);
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "brand_name" varchar(200);
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "logo_url" varchar(500);
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true;

CREATE UNIQUE INDEX IF NOT EXISTS "organizations_slug_unique" ON "organizations" ("slug");

ALTER TABLE "protocol_templates" ADD COLUMN IF NOT EXISTS "organization_id" uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'protocol_templates_organization_id_fkey'
  ) THEN
    ALTER TABLE "protocol_templates"
      ADD CONSTRAINT "protocol_templates_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "protocol_templates_organization_idx"
  ON "protocol_templates" ("organization_id");

-- Backfill slug column from the legacy system_settings mapping. Each mapping
-- row is key 'organization_slug:<slug>' with a text value holding the org id.
-- Only fills NULL slugs and skips ids that don't exist.
UPDATE "organizations" o
SET "slug" = sub.slug
FROM (
  SELECT split_part(s.key, ':', 2) AS slug, trim(s.value) AS org_id
  FROM "system_settings" s
  WHERE s.key LIKE 'organization_slug:%'
) sub
WHERE o."slug" IS NULL
  AND sub.org_id <> ''
  AND o."id"::text = sub.org_id;
