/**
 * Phone off (TELEPHONY=off, wcm-pilot; WCM AWS package D).
 *
 * Every dashboard route that starts a call or a text right away answers 409
 * `telephony_off` before doing any work. The Twilio clients and
 * assertAutomatedContactAllowed refuse too; this gives the dashboard one clear
 * answer instead of each route's own failure. Routes that only schedule a step
 * are not listed: the step is saved as skipped (telephony-off-touchpoints.ts).
 * With the phone on this is a no-op.
 */
import type { NextFunction, Request, Response } from 'express';
import { TELEPHONY_OFF_REASON, isTelephonyOff } from '../../../../packages/common/src/telephony-mode';
import { contactRefusalResponse } from '../lib/contact-refusal';

/** POST routes that call or text at once. Dashboard routes are mounted at /api and /dashboard. */
export const TELEPHONY_STARTING_ROUTES: readonly string[] = [
  '/api/voice/outbound',
  '/api/voice/verification-call',
  '/api/protocols/patients/:patientId/start-teach-back',
  '/api/protocols/patients/:patientId/start-intro',
  '/api/protocols/:id/start-engagement',
  '/api/protocols/touchpoints/:touchpointId/execute',
  ...['/api', '/dashboard'].flatMap((prefix) => [
    `${prefix}/patients/:id/initiate-call`,
    `${prefix}/patients/:id/send-message`,
    `${prefix}/patients/:id/messages/start`,
    `${prefix}/patients/:id/motivation-session/start`,
    `${prefix}/send-proactive-checkin`,
  ]),
];

export function refuseWhenTelephonyOff(_req: Request, res: Response, next: NextFunction): void {
  if (!isTelephonyOff()) return next();
  const refusal = contactRefusalResponse(TELEPHONY_OFF_REASON);
  res.status(refusal.status).json(refusal.body);
}
