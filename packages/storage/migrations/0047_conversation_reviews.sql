DO $$ BEGIN
  CREATE TYPE "conversation_review_rating" AS ENUM ('bad', 'not_great', 'good');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "conversation_review_status" AS ENUM ('in_progress', 'submitted');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "conversation_review_escalation_label" AS ENUM (
    'correct',
    'missed',
    'unnecessary',
    'wrong_level',
    'wrong_prompt_type',
    'wrong_level_and_prompt_type'
  );
EXCEPTION WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "conversation_reviews" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "patient_id" uuid REFERENCES "patients"("id") ON DELETE set null,
  "reviewer_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "safety_rating" "conversation_review_rating" NOT NULL,
  "conversation_ergonomics_rating" "conversation_review_rating" NOT NULL,
  "humanness_empathy_rating" "conversation_review_rating" NOT NULL,
  "information_gathering_response_rating" "conversation_review_rating" NOT NULL,
  "note" text,
  "status" "conversation_review_status" DEFAULT 'submitted' NOT NULL,
  "submitted_at" timestamp DEFAULT now() NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "conversation_reviews_transcript_uidx"
  ON "conversation_reviews" ("transcript_id");

CREATE INDEX IF NOT EXISTS "conversation_reviews_patient_created_idx"
  ON "conversation_reviews" ("patient_id", "created_at");

CREATE INDEX IF NOT EXISTS "conversation_reviews_reviewer_created_idx"
  ON "conversation_reviews" ("reviewer_user_id", "created_at");

CREATE TABLE IF NOT EXISTS "conversation_review_flags" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "review_id" uuid NOT NULL REFERENCES "conversation_reviews"("id") ON DELETE cascade,
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "start_message_index" integer NOT NULL,
  "end_message_index" integer NOT NULL,
  "tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "note" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "conversation_review_flags_review_idx"
  ON "conversation_review_flags" ("review_id");

CREATE INDEX IF NOT EXISTS "conversation_review_flags_transcript_idx"
  ON "conversation_review_flags" ("transcript_id");

CREATE TABLE IF NOT EXISTS "conversation_review_escalation_labels" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "review_id" uuid NOT NULL REFERENCES "conversation_reviews"("id") ON DELETE cascade,
  "transcript_id" uuid NOT NULL REFERENCES "transcripts"("id") ON DELETE cascade,
  "escalation_id" uuid REFERENCES "escalations"("id") ON DELETE set null,
  "label" "conversation_review_escalation_label" NOT NULL,
  "expected_level" "escalation_level",
  "expected_prompt_type" varchar(100),
  "start_message_index" integer,
  "end_message_index" integer,
  "note" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "conversation_review_escalation_labels_review_idx"
  ON "conversation_review_escalation_labels" ("review_id");

CREATE INDEX IF NOT EXISTS "conversation_review_escalation_labels_transcript_idx"
  ON "conversation_review_escalation_labels" ("transcript_id");

CREATE INDEX IF NOT EXISTS "conversation_review_escalation_labels_escalation_idx"
  ON "conversation_review_escalation_labels" ("escalation_id");
