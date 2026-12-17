-- Migration: Add care_management_note column to interaction_checklists
-- This enables storing detailed care management notes generated from transcripts

ALTER TABLE interaction_checklists 
ADD COLUMN IF NOT EXISTS care_management_note TEXT;

COMMENT ON COLUMN interaction_checklists.care_management_note IS 'Detailed Markdown care management note generated from conversation transcript';
