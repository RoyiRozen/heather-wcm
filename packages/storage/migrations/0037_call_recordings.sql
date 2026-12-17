-- Store a mixed mp3 of each Twilio voice conversation.
-- The mp3 bytes live in Vercel Blob; this table holds the URL + metadata
-- and links back to the Twilio call (call_sid) and our streaming session.

CREATE TABLE IF NOT EXISTS call_recordings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_sid VARCHAR(34) NOT NULL,
  session_id UUID REFERENCES streaming_sessions(id) ON DELETE SET NULL,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  twilio_recording_sid VARCHAR(34),
  blob_url TEXT,
  duration_sec INTEGER,
  size_bytes INTEGER,
  channels INTEGER,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS call_recordings_call_sid_idx ON call_recordings(call_sid);
CREATE INDEX IF NOT EXISTS call_recordings_patient_id_idx ON call_recordings(patient_id);
CREATE INDEX IF NOT EXISTS call_recordings_session_id_idx ON call_recordings(session_id);

COMMENT ON TABLE call_recordings IS 'Mixed mp3 recordings of Twilio voice conversations (file in Vercel Blob, URL stored here).';
COMMENT ON COLUMN call_recordings.status IS 'pending | stored | failed | absent';
COMMENT ON COLUMN call_recordings.blob_url IS 'Public Vercel Blob URL to the mp3 (null until status=stored).';
