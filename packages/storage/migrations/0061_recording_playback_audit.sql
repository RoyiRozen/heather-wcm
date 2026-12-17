CREATE TABLE IF NOT EXISTS "call_recording_playback_audits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "recording_id" uuid NOT NULL REFERENCES "call_recordings"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE SET NULL,
  "ip_address" text,
  "user_agent" text,
  "accessed_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "call_recording_playback_audits_recording_accessed_idx"
  ON "call_recording_playback_audits" ("recording_id", "accessed_at");
CREATE INDEX IF NOT EXISTS "call_recording_playback_audits_user_accessed_idx"
  ON "call_recording_playback_audits" ("user_id", "accessed_at");

COMMENT ON COLUMN "call_recordings"."blob_url" IS
  'Internal private-blob URL or local recording locator; never return directly to clients.';
