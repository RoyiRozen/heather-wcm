/**
 * Who does an automated outbound contact actually reach? (Block 11, 2026-08-18)
 *
 * Brock/Kay, Aug 14: many CTP patients are reached through a caregiver —
 * "Heather may be calling the granddaughter and asking her, did your
 * grandmother weigh herself today." Until now every automated call and SMS
 * dialled `patient.phone` directly, in ~eight separate places.
 *
 * This is the ONE chokepoint: every automated dial (protocol executor, near-term
 * callback, missed-call SMS, campaign interventions, the manual/test-lab call
 * route) resolves the target here. If the patient has an active primary-contact
 * caregiver (escalation_targets.is_primary_contact), the caregiver's phone is
 * used and the caller learns WHO it is talking to so the session can be framed
 * in the third person and answers marked caregiver-reported. Otherwise the
 * patient's own phone, exactly as before — zero behaviour change for the
 * default case.
 *
 * Deliberately NOT applied to: clinician escalation pages (those go to the
 * care team, not the patient), and the emergency 9-1-1 guidance (spoken to
 * whoever is on the line).
 */
// The repositories below are imported LAZILY, inside the two functions that
// need them. This module is now a dependency of essentially every outbound
// call/SMS site (via `assertAutomatedContactAllowed`), so keeping it a light
// leaf means adding the hook to a file does not drag the repository/db/schema
// graph into it. patient-outreach-stop.ts is a leaf for the same reason.
import type { EscalationTarget } from '../schema';
import { PATIENT_OUTREACH_STOPPED, isPatientOutreachStopped } from './patient-outreach-stop';
import { TELEPHONY_OFF_REASON, isTelephonyOff } from '../../../common/src/telephony-mode';

export const CAREGIVER_RELATIONSHIPS = ['spouse', 'child', 'grandchild', 'aide', 'friend', 'other'] as const;
export type CaregiverRelationship = (typeof CAREGIVER_RELATIONSHIPS)[number];

export function isCaregiverRelationship(value: unknown): value is CaregiverRelationship {
  return typeof value === 'string' && (CAREGIVER_RELATIONSHIPS as readonly string[]).includes(value);
}

export type OutboundDialTarget = {
  /** E.164 (or whatever the source row holds) number to dial / text. */
  phone: string;
  /** 'patient' = the patient's own number (default); 'caregiver' = a primary contact. */
  role: 'patient' | 'caregiver';
  /** Present only when role === 'caregiver'. */
  caregiver: {
    targetId: string;
    name: string | null;
    relationshipToPatient: CaregiverRelationship | null;
    /** Free-text relationship as entered ("granddaughter, lives with her"). */
    relationshipDetail: string | null;
    consentRecordedAt: Date | null;
  } | null;
  /** True when a safety policy says the populated target must not be contacted. */
  blocked?: boolean;
  /** Machine-readable policy reason; null when the target may be contacted. */
  blockedReason?: DemoDialBlockedReason | null;
};

/**
 * Retired 2026-10-15 (Royi): the demo-org phone allowlist (DEMO_ALLOWED_PHONES)
 * is gone, so every number in every organization may be called, texted and
 * enrolled. The type and the `blocked` fields stay so existing call sites
 * compile; nothing produces a refusal any more.
 */
export type DemoDialBlockedReason = 'demo_phone_not_allowed';

/**
 * Cached answer to "is there a `demo` organization, and which id is it?".
 * Used only by `isDemoOrganizationId` to unlock demo-only behaviour. A lookup
 * FAILURE is not cached; the next caller retries.
 */
const DEMO_ORG_CACHE_TTL_MS = 60_000;
type DemoOrgLookup = { demoOrgId: string | null; ok: boolean };
let demoOrgCache: { at: number; demoOrgId: string | null } | null = null;

/** Test seam: drop the cached demo-org lookup. */
export function resetDemoOrgCacheForTests(): void {
  demoOrgCache = null;
}

async function lookupDemoOrgId(now: number): Promise<DemoOrgLookup> {
  if (demoOrgCache && now - demoOrgCache.at < DEMO_ORG_CACHE_TTL_MS) {
    return { demoOrgId: demoOrgCache.demoOrgId, ok: true };
  }
  try {
    const { organizationRepository } = await import('../repositories/organization-repository');
    const org = await organizationRepository.findBySlug('demo');
    demoOrgCache = { at: now, demoOrgId: org?.id ?? null };
    return { demoOrgId: demoOrgCache.demoOrgId, ok: true };
  } catch {
    // Do NOT cache a failure: the next contact re-reads. Callers fail closed
    // only for a patient that could belong to the demo org.
    return { demoOrgId: null, ok: false };
  }
}

/**
 * Is this organization POSITIVELY the demo org? Fails CLOSED (false) on a null
 * org or a lookup failure — the opposite of the dial guard, because callers use
 * it to UNLOCK demo-only behaviour (unsigned clinical defaults, test-mode payer
 * checks), never to block a contact. Same cached lookup as the guard.
 */
export async function isDemoOrganizationId(organizationId: string | null | undefined): Promise<boolean> {
  if (!organizationId) return false;
  const lookup = await lookupDemoOrgId(Date.now());
  return lookup.ok && lookup.demoOrgId !== null && lookup.demoOrgId === organizationId;
}

/**
 * Why a contact was refused. `patient_outreach_stopped` = an admin pressed
 * "Stop all outreach" for this patient (0123, patient-outreach-stop.ts).
 */
export type AutomatedContactBlockedReason =
  | DemoDialBlockedReason
  | typeof PATIENT_OUTREACH_STOPPED
  | typeof TELEPHONY_OFF_REASON;

export type AutomatedContactDecision =
  | { allowed: true }
  | { allowed: false; reason: AutomatedContactBlockedReason };

/**
 * Office calls only (`purpose: 'office_call'`): the number is not on the
 * office-call dial allow-list. Kept out of AutomatedContactBlockedReason so
 * patient-contact callers (which never pass the purpose) keep today's type.
 */
export type OfficeCallBlockedReason = 'office_number_not_allowed';
export type OfficeCallContactDecision = AutomatedContactDecision | { allowed: false; reason: OfficeCallBlockedReason };

const ALLOWED: AutomatedContactDecision = { allowed: true };
const TELEPHONY_OFF_REFUSAL: AutomatedContactDecision = { allowed: false, reason: TELEPHONY_OFF_REASON };

type AutomatedContactInput = {
  patientId?: string | null;
  organizationId?: string | null;
  to: string | null | undefined;
  /** 'office_call' = Heather dialing an office (clinic, coordinator, pharmacy…), not a patient. */
  purpose?: 'office_call';
};

function digitsOf(phone: string | null | undefined): string {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/**
 * The office-call dial allow-list (Nov 2026). While phone-menu handling is
 * being tested, office calls may dial only our own test lines:
 *   - OFFICE_CALL_ALLOWED_NUMBERS set (comma list): only those numbers;
 *   - else with OFFICE_PHONE_NAV_MODE=on: nothing, until
 *     OFFICE_CALL_ALLOW_ANY_NUMBER=true records that real offices are approved;
 *   - else (off/shadow, no list): today's behavior, every number.
 * Pure: reads only the env it is given.
 */
export function isOfficeCallNumberAllowed(to: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const list = (env.OFFICE_CALL_ALLOWED_NUMBERS ?? '')
    .split(',')
    .map((entry) => digitsOf(entry))
    .filter(Boolean);
  if (list.length > 0) return list.includes(digitsOf(to));
  const mode = (env.OFFICE_PHONE_NAV_MODE ?? '').trim().toLowerCase();
  if (mode === 'on') return (env.OFFICE_CALL_ALLOW_ANY_NUMBER ?? '').trim().toLowerCase() === 'true';
  return true;
}

/**
 * The hook every automated outbound call/SMS site calls before it dials or
 * texts, including calls and texts a staff member starts from the dashboard
 * and calls to a clinic on the patient's behalf. The one policy it enforces
 * today is the per-patient outreach stop: while an admin stop is open for
 * `patientId` the contact is refused with `patient_outreach_stopped`. That is
 * one indexed lookup, and only when a patient id is passed. A lookup failure
 * allows (isPatientOutreachStopped fails open). The demo-org allowlist this hook
 * was built for is retired. Office calls (`purpose: 'office_call'`) are also
 * held to the office-call dial allow-list (isOfficeCallNumberAllowed).
 *
 * Replies to a patient who texted in, clinician pages and live transfers use
 * assertAutomatedContactAllowedForSafetyPath instead, which a stop never blocks.
 */
export async function assertAutomatedContactAllowed(
  input: AutomatedContactInput & { purpose: 'office_call' }
): Promise<OfficeCallContactDecision>;
export async function assertAutomatedContactAllowed(input: AutomatedContactInput): Promise<AutomatedContactDecision>;
export async function assertAutomatedContactAllowed(input: AutomatedContactInput): Promise<OfficeCallContactDecision> {
  // Phone off (TELEPHONY=off, wcm-pilot): nothing is called or texted.
  if (isTelephonyOff()) return TELEPHONY_OFF_REFUSAL;
  if (input.patientId && (await isPatientOutreachStopped(input.patientId))) {
    return { allowed: false, reason: PATIENT_OUTREACH_STOPPED };
  }
  if (input.purpose === 'office_call' && !isOfficeCallNumberAllowed(input.to)) {
    return { allowed: false, reason: 'office_number_not_allowed' };
  }
  return ALLOWED;
}

/**
 * Same hook for the paths that are not outreach: replies to a patient who
 * texted in, clinician escalation pages, symptom notices to the care team and
 * live transfers. Always allows; the per-patient outreach stop never applies.
 */
export async function assertAutomatedContactAllowedForSafetyPath(
  _input: AutomatedContactInput,
  _timeoutMs?: number
): Promise<AutomatedContactDecision> {
  // Phone off is not a contact policy: there is no phone line at all.
  if (isTelephonyOff()) return TELEPHONY_OFF_REFUSAL;
  return ALLOWED;
}

/**
 * Pure mapping from a patient + optional primary contact row to a dial target.
 * Exported so the rule is unit-testable without a database.
 */
export function dialTargetFor(
  patient: { id: string; phone: string | null },
  primary: EscalationTarget | null
): OutboundDialTarget {
  if (primary && primary.active && primary.isPrimaryContact && primary.phone?.trim()) {
    return {
      phone: primary.phone.trim(),
      role: 'caregiver',
      caregiver: {
        targetId: primary.id,
        name: primary.name ?? null,
        relationshipToPatient: isCaregiverRelationship(primary.relationshipToPatient)
          ? primary.relationshipToPatient
          : null,
        relationshipDetail: primary.relationship ?? null,
        consentRecordedAt: primary.primaryContactConsentAt ?? null,
      },
    };
  }
  return { phone: (patient.phone ?? '').trim(), role: 'patient', caregiver: null };
}

/** Resolve the dial target for a patient, consulting the primary contact. */
export async function resolveOutboundDialTarget(patient: {
  id: string;
  phone: string | null;
  organizationId?: string | null;
}): Promise<OutboundDialTarget> {
  let primary: EscalationTarget | null = null;
  try {
    const { escalationTargetRepository } = await import(
      '../repositories/escalation-target-repository'
    );
    primary = await escalationTargetRepository.findPrimaryContact(patient.id);
  } catch {
    // Fail toward today's behaviour: dial the patient. Never let a lookup error
    // block a scheduled contact.
    primary = null;
  }
  return { ...dialTargetFor(patient, primary), blocked: false, blockedReason: null };
}
