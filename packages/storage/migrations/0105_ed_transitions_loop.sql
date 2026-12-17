-- 0105 — ED transitions loop data model (FEATURE_ED_TRANSITIONS, off by default; 2026-09-20).
--
-- Adds same-day touchpoint vocabulary, org-configured follow-up destinations,
-- durable discharge follow-up requirements, patient-stated coverage observations,
-- and the second-reader teach-back fields. Nothing reads these additions in this
-- change; the migration is additive + idempotent so the entire loop lands dark.

-- C1. same-day touchpoint semantic
ALTER TYPE "time_of_day" ADD VALUE IF NOT EXISTS 'same_day';

-- C2. org-configured follow-up destinations (the routing targets)
CREATE TABLE IF NOT EXISTS "followup_destinations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "kind" varchar(40) NOT NULL,            -- specialist_clinic | pcp_clinic | fqhc | community_health_center | financial_counseling | coverage_enrollment_assister | charity_pharmacy | community_resource
  "label" varchar(120) NOT NULL,
  "specialties" jsonb NOT NULL DEFAULT '[]',   -- ["cardiology","gastroenterology","primary_care"] ; [] = any
  "payer_classes" jsonb NOT NULL DEFAULT '[]', -- ["commercial","medicare","medicaid","uninsured","unknown"] ; [] = any
  "scheduling_mode" varchar(30) NOT NULL,      -- coordinator_call | patient_calls | referral_only | info_only
  "phone" varchar(20),
  "address" text,
  "availability_hours" jsonb NOT NULL DEFAULT '{}',  -- same shape as care_settings.availability_hours
  "notes" text,
  "priority_order" integer NOT NULL DEFAULT 0,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "followup_destinations_org_active_idx" ON "followup_destinations"("organization_id", "is_active");

-- C3. what the discharge asked for, and whether it happened
CREATE TABLE IF NOT EXISTS "followup_requirements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "requirement_type" varchar(30) NOT NULL,     -- pcp | specialist | ed_recheck | imaging | lab | wound_check | other
  "specialty" varchar(60),
  "provider_name" varchar(150),
  "due_by" date,
  "window_label" varchar(60),                  -- "in 3 to 5 days", "1 to 2 weeks" (verbatim from the document)
  "source" varchar(30) NOT NULL,               -- discharge_summary | enrollment | heather | care_team
  "status" varchar(20) NOT NULL DEFAULT 'unbooked',  -- unbooked | booked | attended | missed | waived | cancelled
  "booked_by" varchar(30),                     -- coordinator_call | patient_self | care_team | pre_existing
  "scheduled_appointment_id" uuid,
  "appointment_followup_id" uuid,
  "coordinator_request_id" uuid,
  "routing" jsonb,                             -- { destinationId, destinationLabel, action, basis: [...], routedAt, payerClass, coverageStatus }
  "routed_at" timestamp,
  "status_changed_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "followup_requirements_patient_status_idx" ON "followup_requirements"("patient_id", "status");
CREATE INDEX IF NOT EXISTS "followup_requirements_due_idx" ON "followup_requirements"("status", "due_by");

-- C4. coverage as the patient said it, and as the system verified it
CREATE TABLE IF NOT EXISTS "coverage_observations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "source" varchar(30) NOT NULL,               -- patient_call | patient_sms | registration | care_team | eligibility_api
  "payer_class" varchar(20),                   -- commercial | medicare | medicaid | uninsured | unsure
  "plan_label" varchar(120),                   -- free text as spoken; never an ID
  "has_card" boolean,
  "changed_since_visit" boolean,
  "eligibility_status" varchar(20),            -- active | inactive | unavailable | unknown
  "matches_record" boolean,                    -- payer_class vs patients.payer at the time
  "detail" text,
  "recorded_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "coverage_observations_patient_idx" ON "coverage_observations"("patient_id", "recorded_at");

ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "payer_confirmed_at" timestamp;
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "payer_confirmed_source" varchar(30);
ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "payer_plan_label" varchar(120);

-- C5. teach-back second reader
ALTER TABLE "teach_back_results" ADD COLUMN IF NOT EXISTS "scored_outcome" varchar(12);   -- correct|partial|incorrect
ALTER TABLE "teach_back_results" ADD COLUMN IF NOT EXISTS "scored_confidence" numeric(4,3);
ALTER TABLE "teach_back_results" ADD COLUMN IF NOT EXISTS "scored_missing_concepts" jsonb;
ALTER TABLE "teach_back_results" ADD COLUMN IF NOT EXISTS "scorer_model" varchar(60);
ALTER TABLE "teach_back_results" ADD COLUMN IF NOT EXISTS "scored_at" timestamp;
ALTER TABLE "teach_back_results" ADD COLUMN IF NOT EXISTS "required" boolean;           -- priority 1 at scoring time

-- C6 (this task's addition, not in the original Part C list): coordinator
-- appointment requests gain an optional routed destination so the coordinator
-- call can dial a follow-up destination instead of only patients.coordinator_phone.
ALTER TABLE "coordinator_appointment_requests" ADD COLUMN IF NOT EXISTS "destination_id" uuid;
ALTER TABLE "coordinator_appointment_requests" ADD COLUMN IF NOT EXISTS "destination_phone" varchar(20);
ALTER TABLE "coordinator_appointment_requests" ADD COLUMN IF NOT EXISTS "requirement_id" uuid;
-- New status value 'awaiting_availability' for the varchar status column above
-- (not a pg enum, so no ALTER TYPE needed): used when a requirement is routed
-- to a coordinator_call destination but Heather has not yet captured the
-- patient's availability.

-- ADD-A1 (addendum section A, G7, G11, G6): the Heather action ledger, the
-- one-tap approval columns, destination network status, and the coordinator
-- request call kind. Additive + idempotent; nothing reads these yet.

-- Addendum section A: what Heather did, recorded as rows (not inferred).
CREATE TABLE IF NOT EXISTS "heather_actions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "patients"("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "transcripts"("id") ON DELETE SET NULL,
  "at" timestamp NOT NULL DEFAULT now(),
  "kind" varchar(40) NOT NULL,        -- see ACTION_KINDS in packages/triage/src/heather-actions.ts
  "actor" varchar(20) NOT NULL DEFAULT 'heather',  -- heather | system | navigator | patient
  "summary" text NOT NULL,            -- one plain sentence, patient-safe wording, no clinical inference
  "ref_type" varchar(40),             -- followup_requirement | coordinator_request | escalation | pending_item | teach_back_result | coverage_observation | message | scheduled_touchpoint
  "ref_id" uuid,
  "outcome" varchar(30),              -- done | pending_verification | verified | failed | superseded | awaiting_approval | approved
  "verification" text,                -- how we know it landed (sms delivered, appointment row, patient said so on call N)
  "reason" varchar(40),               -- kind=handoff only: one of EXCEPTION_REASONS
  "proposed_action" text,             -- kind=handoff only: what the navigator should do (REQUIRED, asserted in code)
  "promised_to_patient_at" timestamp, -- kind=handoff: Heather told the patient a human would follow up
  "promise_kept_at" timestamp,        -- set when the navigator closes the linked item
  -- G7: one-tap approval. An approval is a heather_actions row with
  -- outcome='awaiting_approval'; the nurse taps once in the navigator queue
  -- and the row executes and closes itself. It never creates a pending item.
  "approval_required" boolean NOT NULL DEFAULT false,
  "approved_at" timestamp,
  "approved_by_user_id" uuid,
  "executed_at" timestamp,
  "execution_ref" text,
  "execution" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "heather_actions_patient_at_idx" ON "heather_actions"("patient_id", "at");
CREATE INDEX IF NOT EXISTS "heather_actions_handoff_open_idx" ON "heather_actions"("kind", "promise_kept_at") WHERE "kind" = 'handoff';

-- G11: in-network as data, not narration.
ALTER TABLE "followup_destinations" ADD COLUMN IF NOT EXISTS "network_status" varchar(20) NOT NULL DEFAULT 'unknown'; -- in_network | out_of_network | unknown

-- G6: coordinator_appointment_requests can now carry a pharmacy/transport
-- third-party call in addition to a booking call.
ALTER TABLE "coordinator_appointment_requests" ADD COLUMN IF NOT EXISTS "call_kind" varchar(20) NOT NULL DEFAULT 'booking'; -- booking | pharmacy | transport

-- dashboard_notifications.type is varchar (see below), not a pg enum, so no
-- ALTER TYPE is needed here for the new 'teach_back_review' / 'promise_at_risk'
-- notification types; the TS union (when one exists) carries them instead.
