/**
 * The HTTP answer when assertAutomatedContactAllowed refuses a call or text a
 * staff member started from the dashboard (send message, start messaging,
 * motivation session, enrollment confirmation, outbound call). One wording per
 * reason, so every route says the same thing.
 */
import type { Response } from 'express';
import type { AutomatedContactBlockedReason } from '../../../../packages/storage/src/lib/outbound-dial-target';
import {
  PATIENT_OUTREACH_STOPPED_CODE,
  isPatientOutreachStoppedError,
} from '../../../../packages/storage/src/lib/patient-outreach-stop';
import {
  TELEPHONY_OFF_MESSAGE,
  TELEPHONY_OFF_REASON,
} from '../../../../packages/common/src/telephony-mode';

/**
 * For a route's catch block: a PatientOutreachStoppedError thrown by a
 * scheduling chokepoint (add a touchpoint, rerun a step, save a graph, resume
 * or create a protocol) becomes the same 409 as a refused call or text.
 * Returns true when it answered the request.
 */
export function sendIfOutreachStopped(error: unknown, res: Response): boolean {
  if (!isPatientOutreachStoppedError(error)) return false;
  const refusal = contactRefusalResponse('patient_outreach_stopped');
  res.status(refusal.status).json(refusal.body);
  return true;
}

export function contactRefusalResponse(reason: AutomatedContactBlockedReason): {
  status: number;
  body: { error: string; message: string; code?: string };
} {
  if (reason === 'patient_outreach_stopped') {
    return {
      status: 409,
      body: {
        error: 'Outreach stopped for this patient',
        code: PATIENT_OUTREACH_STOPPED_CODE,
        message:
          'An admin stopped all outreach for this patient. An admin must allow outreach again (on the patient page or in Admin, Protocol controls) before Heather can call or text them.',
      },
    };
  }
  if (reason === TELEPHONY_OFF_REASON) {
    return {
      status: 409,
      body: {
        error: 'Calls and texts are off',
        code: TELEPHONY_OFF_REASON,
        message: `${TELEPHONY_OFF_MESSAGE} Nothing was sent.`,
      },
    };
  }
  // The retired demo-org allowlist; nothing produces this reason any more.
  return {
    status: 403,
    body: {
      error: 'Number not allowed for the demo organization',
      message: 'Only numbers listed in DEMO_ALLOWED_PHONES may be contacted for the demo org.',
    },
  };
}
