CREATE TABLE IF NOT EXISTS "runtime_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "timestamp" timestamp DEFAULT now() NOT NULL,
  "level" varchar(16) NOT NULL,
  "context" varchar(120) NOT NULL,
  "message" text NOT NULL,
  "raw" text NOT NULL,
  "channel" varchar(24),
  "session_id" varchar(120),
  "call_sid" varchar(64),
  "callflow_event" varchar(160),
  "data" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runtime_logs_timestamp_idx" ON "runtime_logs" ("timestamp");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runtime_logs_session_id_idx" ON "runtime_logs" ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runtime_logs_call_sid_idx" ON "runtime_logs" ("call_sid");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runtime_logs_callflow_event_idx" ON "runtime_logs" ("callflow_event");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runtime_logs_context_idx" ON "runtime_logs" ("context");
