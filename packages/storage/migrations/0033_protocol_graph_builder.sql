ALTER TABLE "protocol_templates"
  ADD COLUMN IF NOT EXISTS "template_family_id" uuid,
  ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "access_scope" varchar(20) NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS "canvas_state" jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE "protocol_touchpoints"
  ADD COLUMN IF NOT EXISTS "title" varchar(150),
  ADD COLUMN IF NOT EXISTS "layout_x" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "layout_y" integer NOT NULL DEFAULT 0;

ALTER TABLE "scheduled_protocol_touchpoints"
  ALTER COLUMN "touchpoint_id" DROP NOT NULL;

ALTER TABLE "scheduled_protocol_touchpoints"
  ADD COLUMN IF NOT EXISTS "definition_snapshot" jsonb;

UPDATE "protocol_templates"
SET
  "template_family_id" = COALESCE("template_family_id", "id"),
  "version" = COALESCE("version", 1),
  "access_scope" = CASE
    WHEN "type" = 'preset' THEN 'shared'
    ELSE COALESCE(NULLIF("access_scope", ''), 'private')
  END,
  "canvas_state" = CASE
    WHEN "canvas_state" IS NULL OR "canvas_state" = '{}'::jsonb
      THEN jsonb_build_object('x', 0, 'y', 0, 'zoom', 0.9)
    ELSE "canvas_state"
  END;

WITH ranked_touchpoints AS (
  SELECT
    pt."id",
    pt."purpose",
    pt."day_offset",
    pt."minute_offset",
    pt."time_of_day",
    pt."channel",
    pt."checklist_items",
    pt."message_template",
    pt."prompt_override",
    pt."depends_on_touchpoint_id",
    pt."run_if_outcomes",
    pt."sort_order",
    row_number() OVER (
      PARTITION BY pt."template_id", pt."day_offset"
      ORDER BY pt."sort_order", pt."created_at", pt."id"
    ) - 1 AS lane_index
  FROM "protocol_touchpoints" pt
)
UPDATE "protocol_touchpoints" AS pt
SET
  "title" = COALESCE(
    NULLIF(pt."title", ''),
    initcap(replace(regexp_replace(rt."purpose", '^manual_', ''), '_', ' '))
  ),
  "layout_x" = CASE
    WHEN pt."layout_x" = 0 THEN rt."day_offset" * 320
    ELSE pt."layout_x"
  END,
  "layout_y" = CASE
    WHEN pt."layout_y" = 0 THEN rt."lane_index" * 168
    ELSE pt."layout_y"
  END
FROM ranked_touchpoints rt
WHERE pt."id" = rt."id";

UPDATE "scheduled_protocol_touchpoints" AS spt
SET "definition_snapshot" = jsonb_build_object(
  'id', spt."id",
  'title', COALESCE(pt."title", initcap(replace(regexp_replace(pt."purpose", '^manual_', ''), '_', ' '))),
  'channel', pt."channel",
  'dayOffset', pt."day_offset",
  'minuteOffset', pt."minute_offset",
  'timeOfDay', pt."time_of_day",
  'purpose', pt."purpose",
  'checklistItems', COALESCE(pt."checklist_items", '[]'::jsonb),
  'messageTemplate', pt."message_template",
  'promptOverride', pt."prompt_override",
  'layout', jsonb_build_object(
    'x', COALESCE(pt."layout_x", 0),
    'y', COALESCE(pt."layout_y", 0)
  ),
  'sourceType', 'template',
  'templateTouchpointId', pt."id",
  'dependsOnNodeId', spt."dependency_id",
  'whenOutcomes', COALESCE(pt."run_if_outcomes", '[]'::jsonb)
)
FROM "protocol_touchpoints" pt
WHERE spt."definition_snapshot" IS NULL
  AND spt."touchpoint_id" = pt."id";

CREATE INDEX IF NOT EXISTS "idx_protocol_templates_family_version"
  ON "protocol_templates" ("template_family_id", "version");

CREATE INDEX IF NOT EXISTS "idx_protocol_templates_access_scope"
  ON "protocol_templates" ("access_scope");
