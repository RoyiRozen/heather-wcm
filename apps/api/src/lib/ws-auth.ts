/**
 * Socket login (Nov 16, 2026, architecture review: "two WebSockets accept
 * connections without login").
 *
 *  - The live dashboard socket replayed recent alerts — patient names and
 *    phone numbers — to anyone who connected.
 *  - The browser-voice socket loaded a patient's chart from a patientId (or a
 *    phone number, via alias resolution) passed by an anonymous connection.
 *
 * Both now require a signed-in user: the dashboard socket to connect at all,
 * the browser-voice socket whenever the connection names a patient or passes
 * a chart context or protocol override. The anonymous visitor chat sends none
 * of those and is untouched.
 *
 * WS_AUTH_REQUIRED=false turns enforcement off (local tooling); wcm-pilot
 * ignores the switch and always enforces — the same pattern as
 * TWILIO_SIGNATURE_MODE and invite-only sign-up.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import { isWcmPilotRuntime } from './pilot-runtime';
import { computeOrgScope, patientWritableInScope } from '../middleware/org-scope';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { resolvePatientIdentifier } from './patient-context-loader';

const logger = createLogger('ws-auth');

export function isWsAuthRequired(): boolean {
  if (isWcmPilotRuntime()) return true;
  const v = process.env.WS_AUTH_REQUIRED?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

/**
 * The browser-voice gate, pure so it is testable: the reason to refuse this
 * connection, or null to let it through. Naming a patient loads that chart,
 * so it needs a verified user. Only the patientId is gated: the anonymous
 * visitor chat legitimately sends a conversation carryover (patientContext)
 * when its voice connection reconnects, and that text is the visitor's own
 * conversation, not a chart.
 */
export function wsPatientSessionGate(options: {
  patientId?: string | null;
  userId?: string | null;
}): string | null {
  if (!options.patientId) return null;
  if (options.userId) return null;
  return 'Sign in to start a voice session for a patient.';
}

/**
 * May this signed-in user open a voice session on this patient? Resolves the
 * alias the same way the session will, then applies the same org-scope rule
 * the patient HTTP routes use (unscoped users: yes; an org-less patient: yes;
 * otherwise only a patient in one of the user's orgs). Returns the refusal
 * message, or null when allowed. Fails closed on a read error.
 */
export async function wsPatientScopeDenied(
  userId: string,
  requestedPatientId: string
): Promise<string | null> {
  try {
    const user = await userRepository.findById(userId);
    if (!user) return 'Sign in to start a voice session for a patient.';
    const scope = await computeOrgScope({ id: user.id, role: user.role || 'case_manager' });

    // UUID, phone or template alias — resolved the same way the session will.
    const resolved = await resolvePatientIdentifier(requestedPatientId);
    const patient = resolved.patient;
    if (!patient) return null; // nothing resolves; the session loads no chart

    if (!patientWritableInScope(scope.organizationIds, patient)) {
      logger.warn('Refused browser-voice session outside the user\'s org scope', {
        userId,
        patientId: patient.id,
      });
      return 'You do not have access to this patient.';
    }
    return null;
  } catch (error) {
    logger.error('Browser-voice patient scope check failed; refusing', error, { userId });
    return 'Could not verify access to this patient. Try again.';
  }
}
