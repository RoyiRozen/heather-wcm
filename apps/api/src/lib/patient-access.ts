/**
 * Patient access authorization.
 *
 * Centralizes the check for "can this authenticated user open a chat / load PHI
 * for this patientId?". Today the product's ACL model is flat: any authenticated
 * user with role `case_manager` or `admin` can read any patient record. We
 * encode that here so the rule is in ONE place and can be tightened later
 * (e.g., per-patient assignment) without touching call sites.
 *
 * Never call patientRepository.findById() directly from chat-facing routes with
 * a client-supplied patientId. Always go through assertUserCanAccessPatient.
 */

import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { createLogger } from '../../../../packages/common/src/logger';
import { computeOrgScope } from '../middleware/org-scope';
import { isCareTeamOrDeveloperRole } from '../middleware/auth';

const logger = createLogger('patient-access');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PatientAccessDenialReason =
  | 'anonymous'
  | 'invalid-patient-id'
  | 'patient-not-found'
  | 'role-not-authorized'
  | 'out-of-scope';

export interface PatientAccessGrant {
  allowed: true;
  patient: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    organizationId: string | null;
  };
}

export interface PatientAccessDenial {
  allowed: false;
  reason: PatientAccessDenialReason;
  publicMessage: string;
  status: 400 | 401 | 403 | 404;
}

export type PatientAccessResult = PatientAccessGrant | PatientAccessDenial;

const DEFAULT_PATIENT_ACCESS_ROLES: ReadonlySet<string> = new Set([
  'admin',
  'case_manager',
  'physician',
  'resident',
  'care_manager',
]);

export async function checkPatientAccess(options: {
  userId: string | undefined;
  userRole: string | undefined;
  patientId: string | undefined;
  /** Which roles may open a patient. Default: the clinical roles above (HTTP chat). */
  isRoleAllowed?: (role: string) => boolean;
}): Promise<PatientAccessResult> {
  const { userId, userRole, patientId } = options;
  const isRoleAllowed = options.isRoleAllowed ?? ((role: string) => DEFAULT_PATIENT_ACCESS_ROLES.has(role));

  if (!userId) {
    return {
      allowed: false,
      reason: 'anonymous',
      publicMessage: 'Authentication is required to attach a patient to this chat.',
      status: 401,
    };
  }

  if (!patientId || !UUID_REGEX.test(patientId)) {
    return {
      allowed: false,
      reason: 'invalid-patient-id',
      publicMessage: 'A valid patient identifier is required.',
      status: 400,
    };
  }

  if (userRole && !isRoleAllowed(userRole)) {
    logger.warn('User with unrecognized role attempted patient access', { userId, userRole });
    return {
      allowed: false,
      reason: 'role-not-authorized',
      publicMessage: 'You do not have permission to access this patient.',
      status: 403,
    };
  }

  const patient = await patientRepository.findById(patientId);
  if (!patient) {
    // Return 404 (not 403) only because the user is already authenticated and
    // this does not constitute a material enumeration vector beyond what any
    // clinician could already see.
    return {
      allowed: false,
      reason: 'patient-not-found',
      publicMessage: 'Patient not found.',
      status: 404,
    };
  }

  return {
    allowed: true,
    patient: {
      id: patient.id,
      firstName: patient.firstName ?? null,
      lastName: patient.lastName ?? null,
      organizationId: patient.organizationId ?? null,
    },
  };
}

/**
 * Security review 2026-11-16: checkPatientAccess plus the user's organization
 * scope (doc 12), for surfaces that open a live session on a patient's chart.
 * Browser voice (/ws/web-client) used to load any patient's chart, given a
 * UUID or a phone number, with no login at all.
 */
export async function checkScopedPatientAccess(options: {
  userId: string | undefined;
  userRole: string | undefined;
  patientId: string | undefined;
}): Promise<PatientAccessResult> {
  // Nov 23, 2026 (code review of the security pass): browser voice is also the
  // Playground and Patient Test Lab, which the developer roles run on every
  // other live-call surface (isCareTeamOrDeveloperRole); the clinical roles the
  // HTTP chat allows stay allowed too.
  const access = await checkPatientAccess({
    ...options,
    isRoleAllowed: (role) => DEFAULT_PATIENT_ACCESS_ROLES.has(role) || isCareTeamOrDeveloperRole(role),
  });
  if (!access.allowed || !options.userId) return access;
  const scope = await computeOrgScope({ id: options.userId, role: options.userRole });
  const organizationIds = scope.organizationIds;
  // Opening a chart is a read: the same rule as patientVisibleInScope, so a
  // scoped user sees only patients in their orgs (not org-less ones).
  if (
    organizationIds &&
    (!access.patient.organizationId || !organizationIds.includes(access.patient.organizationId))
  ) {
    logger.warn('Patient outside the user\'s organizations', { userId: options.userId });
    return {
      allowed: false,
      reason: 'out-of-scope',
      publicMessage: 'You do not have permission to access this patient.',
      status: 403,
    };
  }
  return access;
}
