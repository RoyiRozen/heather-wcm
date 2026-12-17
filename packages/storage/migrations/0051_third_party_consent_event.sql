-- Third-party / caregiver permission gate (CTP pilot CC-7, Jul 2026):
-- when the person on the line is not the patient (e.g. a family member),
-- Heather asks for the caller's relationship and the patient's permission
-- before discussing any medical information. A granted permission is recorded
-- in consent_audit_log as a 'third_party_consent' event (reason carries the
-- spoken relationship; transcript_id ties it to the call). Additive + idempotent.

ALTER TYPE consent_event ADD VALUE IF NOT EXISTS 'third_party_consent';
