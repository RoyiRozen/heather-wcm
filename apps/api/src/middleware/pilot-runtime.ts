import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { isRuntimeSurfaceEnabled, isWcmPilotRuntime } from '../lib/pilot-runtime';
import { requireAuth } from './auth';

const logger = createLogger('pilot-runtime-middleware');

/** Hide operator/dev endpoints completely in the WCM pilot runtime. */
export function hidePilotPrivilegedDiagnostics(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!isRuntimeSurfaceEnabled('privileged-diagnostics')) {
    res.status(404).json({ error: 'Route not found' });
    return;
  }
  next();
}

/** Public signup/acquisition is not part of the workforce-only WCM runtime. */
export function hidePilotPublicAcquisition(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!isRuntimeSurfaceEnabled('public-acquisition')) {
    res.status(404).json({ error: 'Route not found' });
    return;
  }
  next();
}

/** Preserve legacy public behavior elsewhere, but require workforce auth in WCM. */
export function requirePilotWorkforceAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isWcmPilotRuntime()) {
    next();
    return;
  }
  requireAuth(req, res, next);
}

/**
 * Fail safe until the private-media voicemail ingestion chunk is complete.
 *
 * MED-7: this is the most likely reason an inbound call "doesn't work" — the
 * caller hears a polite decline and hangs up, and until now nothing was logged,
 * so the rejection was invisible while looking exactly like a Twilio problem.
 */
export function blockPilotPatientInitiatedLiveVoice(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (isRuntimeSurfaceEnabled('patient-live-voice')) {
    next();
    return;
  }
  logger.warn('Inbound patient-initiated voice call refused by pilot runtime', {
    rejectionBranch: 'patient_live_voice_disabled',
    path: req.path,
    callSid: typeof req.body?.CallSid === 'string' ? req.body.CallSid : undefined,
    from: typeof req.body?.From === 'string' ? req.body.From : undefined,
    hint: "Enable the 'patient-live-voice' runtime surface to accept inbound calls",
  });
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">This number is not accepting live calls yet. Please contact your care team directly. If this is an emergency, call 911.</Say>
  <Hangup/>
</Response>`);
}
