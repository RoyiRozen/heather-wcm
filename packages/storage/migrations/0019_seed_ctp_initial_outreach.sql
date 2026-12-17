-- Seed CTP Initial Outreach Protocol Template and Touchpoints
-- This creates the preset protocol for Community Transition Program initial referral outreach

-- ============================================================================
-- Insert CTP Initial Outreach Protocol Template
-- ============================================================================
INSERT INTO "protocol_templates" (
  "id",
  "name",
  "description",
  "type",
  "preset_key",
  "default_language",
  "is_active",
  "escalation_rules",
  "created_at",
  "updated_at"
) VALUES (
  'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  'CTP Initial Outreach – Post-Referral',
  'Initial outreach protocol for Community Transition Program referrals. Includes two call attempts with 20-30 minute spacing, voicemail scripts, optional SMS pre-notification, and escalation after failed attempts.',
  'preset',
  'ctp_initial_outreach',
  'en',
  true,
  '{
    "max_attempts": 5,
    "attempt_window_days": 7,
    "on_exhausted": {
      "action": "notify_referrer",
      "reason": "unable_to_reach"
    }
  }'::jsonb,
  NOW(),
  NOW()
) ON CONFLICT DO NOTHING;

-- ============================================================================
-- T1: Initial Call Attempt 1
-- ============================================================================
INSERT INTO "protocol_touchpoints" (
  "id",
  "template_id",
  "day_offset",
  "minute_offset",
  "time_of_day",
  "channel",
  "purpose",
  "prompt_override",
  "checklist_items",
  "sort_order",
  "created_at"
) VALUES (
  'b1c2d3e4-f5a6-7890-bcde-f12345678901',
  'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  0,
  0,
  'morning',
  'call',
  'initial_outreach_call_attempt_1',
  E'## CTP Initial Outreach Call Script

### Identity & Trust
1. "Hi, may I please speak with [Patient Name]?"
2. "My name is [Care Manager Name]. I''m a nurse care manager with the Community Transition Program at NewYork-Presbyterian / Weill Cornell."
3. "Your [cardiologist / heart failure team / referring doctor] asked us to reach out after your recent [hospital stay/visit] to help keep you safe at home and hopefully out of the hospital."

### Skepticism Handling
- "I completely understand there are a lot of scam calls. You can call the main line at [callback number] and ask for me by name to confirm."

### Program Explanation (Brief)
- "We send a paramedic and doctor team to check on you at home for a short period after hospitalization."
- "We help with meds, breathing/swelling concerns, labs, follow-up appointments, and making sure you have what you need."
- "We do not replace your regular doctor; we work with your usual doctors."

### Elicit Priorities
- "Before we talk about dates—what is most important to you right now about your health or being at home?"

### Schedule Visit
- Offer two time windows
- Confirm address
- Confirm best phone number
- Capture caregiver info if available
- Note any access issues

### Safety Review
- Brief review of red flags (shortness of breath, severe swelling, chest pain)
- When to call CTP vs 911',
  '[
    {"key": "identity_role_institution", "label": "Introduced self with name, role, and institution", "required": true},
    {"key": "not_a_scam_confirmed", "label": "Addressed scam concerns / offered callback number", "required": true},
    {"key": "ctp_number_shared", "label": "Shared CTP callback number", "required": true},
    {"key": "understands_short_term_support", "label": "Patient understands short-term home support", "required": true},
    {"key": "understands_not_replacing_doctor", "label": "Patient understands CTP does not replace their doctor", "required": true},
    {"key": "heard_examples_of_help", "label": "Shared examples of how CTP helps (meds, labs, etc.)", "required": false},
    {"key": "patient_priority_asked", "label": "Asked patient their health priorities", "required": true},
    {"key": "patient_priority_recorded", "label": "Recorded patient stated priorities", "required": true},
    {"key": "visit_scheduled_datetime", "label": "Scheduled visit date/time confirmed", "required": true},
    {"key": "address_confirmed", "label": "Confirmed patient address", "required": true},
    {"key": "best_phone_confirmed", "label": "Confirmed best contact phone", "required": true},
    {"key": "caregiver_captured", "label": "Captured caregiver info if applicable", "required": false},
    {"key": "access_issues_noted", "label": "Noted any access issues (apartment, gate code, etc.)", "required": false},
    {"key": "red_flags_reviewed", "label": "Reviewed red flag symptoms", "required": true},
    {"key": "when_to_call_ctp_vs_911", "label": "Explained when to call CTP vs 911", "required": true},
    {"key": "reminder_scheduled", "label": "Scheduled reminder for patient", "required": false}
  ]'::jsonb,
  1,
  NOW()
) ON CONFLICT DO NOTHING;

-- ============================================================================
-- T2: Voicemail 1 (if T1 outcome is no_answer/busy)
-- ============================================================================
INSERT INTO "protocol_touchpoints" (
  "id",
  "template_id",
  "day_offset",
  "minute_offset",
  "time_of_day",
  "channel",
  "purpose",
  "message_template",
  "depends_on_touchpoint_id",
  "run_if_outcomes",
  "checklist_items",
  "sort_order",
  "created_at"
) VALUES (
  'c2d3e4f5-a6b7-8901-cdef-234567890123',
  'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  0,
  1,
  'morning',
  'call',
  'voicemail_1',
  E'Hello, [Patient Name]. This is [Name], a nurse case manager with the Community Transition Program at NewYork-Presbyterian / Weill Cornell. Your [team] asked me to call to help set up a home visit after your recent stay. This is not a sales or spam call. Please call me back at [callback number], or I will try you again in about 30 minutes. Thank you.',
  'b1c2d3e4-f5a6-7890-bcde-f12345678901',
  '["no_answer", "busy"]'::jsonb,
  '[]'::jsonb,
  2,
  NOW()
) ON CONFLICT DO NOTHING;

-- ============================================================================
-- T3: Initial Call Attempt 2 (20-30 min after voicemail 1)
-- ============================================================================
INSERT INTO "protocol_touchpoints" (
  "id",
  "template_id",
  "day_offset",
  "minute_offset",
  "time_of_day",
  "channel",
  "purpose",
  "prompt_override",
  "depends_on_touchpoint_id",
  "run_if_outcomes",
  "checklist_items",
  "sort_order",
  "created_at"
) VALUES (
  'd3e4f5a6-b7c8-9012-def0-345678901234',
  'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  0,
  25,
  'morning',
  'call',
  'initial_outreach_call_attempt_2',
  E'## CTP Initial Outreach Call Script (Follow-up Attempt)

**Note: This is a follow-up call after leaving a voicemail about 25 minutes ago.**

### Identity & Trust
1. "Hi, may I please speak with [Patient Name]?"
2. "My name is [Care Manager Name]. I''m a nurse care manager with the Community Transition Program at NewYork-Presbyterian / Weill Cornell."
3. "I left you a voicemail a little while ago. Your [cardiologist / heart failure team / referring doctor] asked us to reach out after your recent [hospital stay/visit] to help keep you safe at home."

### Skepticism Handling
- "I completely understand there are a lot of scam calls. You can call the main line at [callback number] and ask for me by name to confirm."

### Program Explanation (Brief)
- "We send a paramedic and doctor team to check on you at home for a short period after hospitalization."
- "We help with meds, breathing/swelling concerns, labs, follow-up appointments, and making sure you have what you need."
- "We do not replace your regular doctor; we work with your usual doctors."

### Elicit Priorities
- "Before we talk about dates—what is most important to you right now about your health or being at home?"

### Schedule Visit
- Offer two time windows
- Confirm address
- Confirm best phone number
- Capture caregiver info if available
- Note any access issues

### Safety Review
- Brief review of red flags (shortness of breath, severe swelling, chest pain)
- When to call CTP vs 911',
  'c2d3e4f5-a6b7-8901-cdef-234567890123',
  '["left_voicemail"]'::jsonb,
  '[
    {"key": "identity_role_institution", "label": "Introduced self with name, role, and institution", "required": true},
    {"key": "not_a_scam_confirmed", "label": "Addressed scam concerns / offered callback number", "required": true},
    {"key": "ctp_number_shared", "label": "Shared CTP callback number", "required": true},
    {"key": "understands_short_term_support", "label": "Patient understands short-term home support", "required": true},
    {"key": "understands_not_replacing_doctor", "label": "Patient understands CTP does not replace their doctor", "required": true},
    {"key": "heard_examples_of_help", "label": "Shared examples of how CTP helps (meds, labs, etc.)", "required": false},
    {"key": "patient_priority_asked", "label": "Asked patient their health priorities", "required": true},
    {"key": "patient_priority_recorded", "label": "Recorded patient stated priorities", "required": true},
    {"key": "visit_scheduled_datetime", "label": "Scheduled visit date/time confirmed", "required": true},
    {"key": "address_confirmed", "label": "Confirmed patient address", "required": true},
    {"key": "best_phone_confirmed", "label": "Confirmed best contact phone", "required": true},
    {"key": "caregiver_captured", "label": "Captured caregiver info if applicable", "required": false},
    {"key": "access_issues_noted", "label": "Noted any access issues (apartment, gate code, etc.)", "required": false},
    {"key": "red_flags_reviewed", "label": "Reviewed red flag symptoms", "required": true},
    {"key": "when_to_call_ctp_vs_911", "label": "Explained when to call CTP vs 911", "required": true},
    {"key": "reminder_scheduled", "label": "Scheduled reminder for patient", "required": false}
  ]'::jsonb,
  3,
  NOW()
) ON CONFLICT DO NOTHING;

-- ============================================================================
-- T4: Voicemail 2 (if T3 outcome is no_answer/busy)
-- ============================================================================
INSERT INTO "protocol_touchpoints" (
  "id",
  "template_id",
  "day_offset",
  "minute_offset",
  "time_of_day",
  "channel",
  "purpose",
  "message_template",
  "depends_on_touchpoint_id",
  "run_if_outcomes",
  "checklist_items",
  "sort_order",
  "created_at"
) VALUES (
  'e4f5a6b7-c8d9-0123-ef01-456789012345',
  'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  0,
  26,
  'morning',
  'call',
  'voicemail_2',
  E'Hello, [Patient Name]. This is [Name] again from the Community Transition Program at NewYork-Presbyterian / Weill Cornell following up to schedule your home visit after your recent hospitalization. You can reach me at [callback number]. If I don''t hear back, we will try again on another day. Thank you.',
  'd3e4f5a6-b7c8-9012-def0-345678901234',
  '["no_answer", "busy"]'::jsonb,
  '[]'::jsonb,
  4,
  NOW()
) ON CONFLICT DO NOTHING;

-- ============================================================================
-- T5: Optional SMS Pre-notification (only if sms_allowed = true)
-- ============================================================================
INSERT INTO "protocol_touchpoints" (
  "id",
  "template_id",
  "day_offset",
  "minute_offset",
  "time_of_day",
  "channel",
  "purpose",
  "message_template",
  "checklist_items",
  "sort_order",
  "created_at"
) VALUES (
  'f5a6b7c8-d9e0-1234-f012-567890123456',
  'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  0,
  35,
  'morning',
  'sms',
  'optional_sms_pre_notification',
  E'Hello, this is [Name], nurse care manager with the Community Transition Program at NewYork-Presbyterian / Weill Cornell. Your doctor asked us to contact you. I will call you shortly from [phone number] to schedule a home visit.',
  '[]'::jsonb,
  5,
  NOW()
) ON CONFLICT DO NOTHING;

