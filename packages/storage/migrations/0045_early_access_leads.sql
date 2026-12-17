-- 0045_early_access_leads.sql
-- B2C founding-family leads from /signup (early access, pre-funnel).
-- Phone is required: the engaging welcome SMS fires the moment they sign up.
-- texts_consent_at records the checkbox consent (with IP) for that SMS.

CREATE TABLE IF NOT EXISTS early_access_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  email VARCHAR(255) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  texts_consent_at TIMESTAMP NOT NULL DEFAULT NOW(),
  ip_address VARCHAR(64),
  welcome_sms_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  source VARCHAR(40) NOT NULL DEFAULT 'signup_web',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS early_access_leads_email_idx ON early_access_leads(email);
CREATE INDEX IF NOT EXISTS early_access_leads_phone_idx ON early_access_leads(phone);

COMMENT ON TABLE early_access_leads IS 'Founding-family signups captured before the full funnel is enabled. Welcome SMS status: pending | sent | failed | skipped.';
