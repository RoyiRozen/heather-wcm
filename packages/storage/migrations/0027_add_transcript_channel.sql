-- Migration: Add channel column to transcripts table
-- Allows filtering SMS vs voice vs web transcripts to prevent cross-channel contamination

ALTER TABLE transcripts ADD COLUMN channel VARCHAR(10);

-- Backfill: existing transcripts without a channel are most likely voice/web
-- (SMS transcripts created after this migration will be tagged 'sms')
