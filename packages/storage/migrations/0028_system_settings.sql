-- System Settings (key-value store for global config)
CREATE TABLE IF NOT EXISTS system_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMP DEFAULT NOW(),
  updated_by UUID REFERENCES users(id)
);

-- Seed default on-call clinician phone
INSERT INTO system_settings (key, value)
VALUES ('on_call_clinician_phone', '2125550199')
ON CONFLICT (key) DO NOTHING;
