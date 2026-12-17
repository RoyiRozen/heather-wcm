-- Migration: Fix call_sid column length to accommodate web session IDs
-- The call_sid column was 34 chars which is too short for web_${uuid} format

ALTER TABLE streaming_sessions 
ALTER COLUMN call_sid TYPE varchar(50);

