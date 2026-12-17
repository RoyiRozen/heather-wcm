-- 0044_commercial_foundations.sql
-- Commercial launch P0: multi-tenancy (organizations + members), Stripe-backed
-- subscriptions with entitlement caps, consent audit trail (TCPA/ToS/privacy),
-- per-patient escalation targets (family/caregiver routing for the B2C plan),
-- and usage metering for plan caps.
-- Additive + idempotent per house rules. Companion drizzle definitions live in
-- packages/storage/src/schema.ts ("COMMERCIAL FOUNDATIONS" section).
-- Behavior note: nothing reads these tables yet — existing pilot flows unchanged.

CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type VARCHAR(20) NOT NULL DEFAULT 'individual',
  name VARCHAR(200) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE organizations IS 'Tenant: individual (B2C family), practice, or health_system.';
COMMENT ON COLUMN organizations.type IS 'individual | practice | health_system';

CREATE TABLE IF NOT EXISTS organization_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL DEFAULT 'caregiver',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  invited_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS organization_members_org_user_idx
  ON organization_members(organization_id, user_id);
CREATE INDEX IF NOT EXISTS organization_members_user_idx ON organization_members(user_id);

COMMENT ON COLUMN organization_members.role IS 'owner | admin | clinician | case_manager | patient | caregiver';
COMMENT ON COLUMN organization_members.status IS 'invited | active | removed';

CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  stripe_customer_id VARCHAR(64),
  stripe_subscription_id VARCHAR(64),
  plan VARCHAR(40) NOT NULL DEFAULT 'individual_monthly',
  status VARCHAR(30) NOT NULL DEFAULT 'incomplete',
  seat_limit INTEGER NOT NULL DEFAULT 5,
  patient_limit INTEGER NOT NULL DEFAULT 1,
  voice_minutes_cap INTEGER NOT NULL DEFAULT 200,
  current_period_end TIMESTAMP,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_stripe_subscription_idx
  ON subscriptions(stripe_subscription_id);
CREATE INDEX IF NOT EXISTS subscriptions_org_idx ON subscriptions(organization_id);
CREATE INDEX IF NOT EXISTS subscriptions_stripe_customer_idx ON subscriptions(stripe_customer_id);

COMMENT ON TABLE subscriptions IS 'Stripe-backed plan state + entitlement caps. No PHI here and none in Stripe metadata.';
COMMENT ON COLUMN subscriptions.status IS 'Stripe status: incomplete | trialing | active | past_due | canceled | unpaid';
COMMENT ON COLUMN subscriptions.voice_minutes_cap IS 'Fair-use cap per calendar month. Enforced in the scheduler pre-dial check; never cuts an in-progress call or a red-flag re-check.';

CREATE TABLE IF NOT EXISTS consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  patient_id UUID REFERENCES patients(id) ON DELETE CASCADE,
  type VARCHAR(40) NOT NULL,
  version VARCHAR(40) NOT NULL DEFAULT 'v1',
  granted_at TIMESTAMP NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMP,
  ip_address VARCHAR(64),
  source VARCHAR(40) NOT NULL DEFAULT 'signup_web',
  metadata JSONB,
  CONSTRAINT consents_subject_present CHECK (user_id IS NOT NULL OR patient_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS consents_patient_idx ON consents(patient_id);
CREATE INDEX IF NOT EXISTS consents_user_idx ON consents(user_id);

COMMENT ON TABLE consents IS 'Versioned consent audit trail. TCPA (tcpa_voice_sms) is REQUIRED before any outbound call/SMS to a B2C-enrolled number.';
COMMENT ON COLUMN consents.type IS 'tos | privacy | tcpa_voice_sms | data_processing';
COMMENT ON COLUMN consents.source IS 'signup_web | dashboard | import | voice';

CREATE TABLE IF NOT EXISTS escalation_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  kind VARCHAR(30) NOT NULL DEFAULT 'family_seat',
  name VARCHAR(120),
  phone VARCHAR(20) NOT NULL,
  relationship VARCHAR(60),
  min_level VARCHAR(20) NOT NULL DEFAULT 'moderate',
  priority_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS escalation_targets_patient_idx ON escalation_targets(patient_id);

COMMENT ON TABLE escalation_targets IS 'Who receives escalation SMS for a patient when no org care team is on call (B2C family routing). On-call clinician paging for pilot orgs is unchanged.';
COMMENT ON COLUMN escalation_targets.kind IS 'family_seat | self_provided_clinician | org_care_team';
COMMENT ON COLUMN escalation_targets.min_level IS 'moderate | urgent | emergency — lowest escalation level this target is notified about';

CREATE TABLE IF NOT EXISTS usage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  kind VARCHAR(30) NOT NULL,
  call_sid VARCHAR(64),
  voice_seconds INTEGER,
  tokens_input INTEGER,
  tokens_output INTEGER,
  occurred_at TIMESTAMP NOT NULL DEFAULT NOW(),
  metadata JSONB
);

CREATE INDEX IF NOT EXISTS usage_events_org_occurred_idx ON usage_events(organization_id, occurred_at);
CREATE INDEX IF NOT EXISTS usage_events_patient_idx ON usage_events(patient_id);

COMMENT ON COLUMN usage_events.kind IS 'voice_call | sms | reasoning_tokens';

ALTER TABLE patients ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS patients_organization_idx ON patients(organization_id);

COMMENT ON COLUMN patients.organization_id IS 'Tenant owning this patient. NULL = legacy/pilot patient (existing behavior preserved).';
