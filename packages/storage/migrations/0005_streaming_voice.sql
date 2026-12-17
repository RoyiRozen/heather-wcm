-- Streaming Voice Session Tables
-- Migration for near-real-time voice streaming support

-- Streaming session tracking
CREATE TABLE IF NOT EXISTS streaming_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_sid VARCHAR(34),
  patient_id UUID REFERENCES patients(id),
  direction VARCHAR(10) NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  status VARCHAR(20) NOT NULL DEFAULT 'connecting' CHECK (status IN ('connecting', 'active', 'completed', 'failed', 'fallback_mode')),
  started_at TIMESTAMP NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMP,
  total_turns INTEGER DEFAULT 0,
  error_count INTEGER DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Per-turn latency metrics
CREATE TABLE IF NOT EXISTS turn_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES streaming_sessions(id) ON DELETE CASCADE,
  turn_index INTEGER NOT NULL,
  mic_to_partial_ms INTEGER,
  partial_to_final_ms INTEGER,
  final_to_first_token_ms INTEGER,
  first_token_to_audio_ms INTEGER,
  barge_in_reaction_ms INTEGER,
  total_turn_ms INTEGER,
  had_barge_in BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_streaming_sessions_call_sid ON streaming_sessions(call_sid);
CREATE INDEX IF NOT EXISTS idx_streaming_sessions_patient_id ON streaming_sessions(patient_id);
CREATE INDEX IF NOT EXISTS idx_streaming_sessions_status ON streaming_sessions(status);
CREATE INDEX IF NOT EXISTS idx_streaming_sessions_created_at ON streaming_sessions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_turn_metrics_session_id ON turn_metrics(session_id);
CREATE INDEX IF NOT EXISTS idx_turn_metrics_created_at ON turn_metrics(created_at DESC);

