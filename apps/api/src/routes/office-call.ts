/**
 * Office calls (OFFICE_PHONE_NAV_MODE=on): the <Connect action> Twilio requests
 * when an office-call bridge closes its media stream. The bridge recorded what
 * should happen next (press keys and reconnect, play the voicemail message,
 * hang up) in the per-process registry; this route answers with that TwiML.
 * Nothing recorded = hang up, exactly what the bare <Connect> did.
 *
 * Public like the other Twilio webhooks, but every request must carry Twilio's
 * signature AND a signed token naming the call's task.
 */
import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { officeCallRegistry } from '../lib/office-line/registry';
import { officeStreamEndTwiml, verifyOfficeStreamToken } from '../lib/office-line/stream-twiml';
import { requireOfficeCallTwilioSignature } from '../middleware/office-call-signature';

const logger = createLogger('office-call-routes');

export const officeCallRoutes = Router();

officeCallRoutes.all('/stream-ended', requireOfficeCallTwilioSignature, (req: Request, res: Response) => {
  const token = typeof req.query.t === 'string' ? req.query.t : undefined;
  const verified = verifyOfficeStreamToken(token);
  const callSid = typeof req.body?.CallSid === 'string' ? req.body.CallSid : '';
  if (!verified || !callSid) {
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    return;
  }
  const step = officeCallRegistry.takeStreamEnd(callSid);
  logger.info('Office call stream ended', {
    callflowEvent: 'office_call.stream_ended',
    rail: verified.rail,
    taskId: verified.taskId,
    callSid,
    next: step?.type ?? 'hangup',
  });
  res.type('text/xml').send(officeStreamEndTwiml(step, verified));
});
