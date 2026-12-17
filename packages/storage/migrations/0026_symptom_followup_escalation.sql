-- Migration: Add escalation_events table and extend pending_item_type enum
-- for the Symptom Follow-Up protocol workflow

-- 1. Extend pending_item_type enum with new action types
ALTER TYPE pending_item_type ADD VALUE IF NOT EXISTS 'reschedule';
ALTER TYPE pending_item_type ADD VALUE IF NOT EXISTS 'call_pcp';
ALTER TYPE pending_item_type ADD VALUE IF NOT EXISTS 'call_labs';
ALTER TYPE pending_item_type ADD VALUE IF NOT EXISTS 'assign_protocol';

-- 2. Create escalation_events table (tracks individual SMS escalation sends)
CREATE TABLE IF NOT EXISTS escalation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  interaction_checklist_id UUID REFERENCES interaction_checklists(id) ON DELETE SET NULL,
  patient_id UUID NOT NULL REFERENCES patients(id),
  recipient_type VARCHAR(30) NOT NULL, -- 'care_manager', 'pcp', 'insurer'
  recipient_name VARCHAR(150),
  recipient_contact VARCHAR(150),       -- phone number or email
  message TEXT,
  sent_at TIMESTAMP,
  status VARCHAR(30) NOT NULL DEFAULT 'pending', -- 'pending', 'sent', 'failed', 'blocked_missing_contact'
  twilio_sid VARCHAR(34),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- 3. Indexes
CREATE INDEX IF NOT EXISTS idx_escalation_events_checklist ON escalation_events(interaction_checklist_id);
CREATE INDEX IF NOT EXISTS idx_escalation_events_patient ON escalation_events(patient_id);
CREATE INDEX IF NOT EXISTS idx_escalation_events_status ON escalation_events(status);

-- 4. Add interaction_checklist_id column to pending_items for linking action tasks to interactions
ALTER TABLE pending_items ADD COLUMN IF NOT EXISTS interaction_checklist_id UUID REFERENCES interaction_checklists(id) ON DELETE SET NULL;
