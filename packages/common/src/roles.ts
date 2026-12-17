/**
 * Shared role constants (P0 commercial foundations).
 *
 * users.role is a varchar (not a pg enum), so adding roles is app-level only —
 * no migration required. Existing values ('case_manager', 'admin') are unchanged;
 * 'patient' and 'caregiver' are introduced for the B2C plan (P1 signup flow).
 *
 * organization_members.role is the role WITHIN a tenant and is a separate axis
 * from users.role (a user can be a caregiver in one org and an owner of another).
 */

export const USER_ROLES = ['admin', 'case_manager', 'patient', 'caregiver', 'reviewer', 'developer'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ORG_MEMBER_ROLES = [
    'owner',
    'admin',
    'clinician',
    'case_manager',
    'patient',
    'caregiver',
] as const;
export type OrgMemberRole = (typeof ORG_MEMBER_ROLES)[number];

export const ORG_TYPES = ['individual', 'practice', 'health_system'] as const;
export type OrgType = (typeof ORG_TYPES)[number];

export const CONSENT_TYPES = ['tos', 'privacy', 'tcpa_voice_sms', 'data_processing'] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

export function isUserRole(value: string): value is UserRole {
    return (USER_ROLES as readonly string[]).includes(value);
}

export function isOrgMemberRole(value: string): value is OrgMemberRole {
    return (ORG_MEMBER_ROLES as readonly string[]).includes(value);
}
