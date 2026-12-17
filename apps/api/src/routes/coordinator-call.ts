/**
 * Coordinator-call Twilio webhooks (FEATURE_COORDINATOR_BOOKING).
 *
 * Mirrors the consumer clinic-call webhooks (consumer-connections.ts): Twilio
 * fetches /twiml when the coordinator answers → we connect the media stream to
 * the coordinator-call bridge (/ws/coordinator-call) with the requestId; the
 * /status callback finalizes or drives the retry ladder. The signed `t` (6h) is
 * the only credential; the bridge re-checks that the request is still 'calling'
 * with a brief before it says a word.
 *
 * Public (no auth) like the voice webhooks — mounted before the auth middleware.
 */
import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { verifyCoordinatorCallToken, handleCoordinatorCallStatus } from '../lib/coordinator-call';
import { isFeatureEnabled } from '../lib/feature-flags';
import { officeCallRegistry } from '../lib/office-line/registry';
import { officeCallTwiml } from '../lib/office-line/stream-twiml';
import { officePhoneNavMode } from '../../../../packages/triage/src/office-line/settings';

const logger = createLogger('coordinator-call-routes');

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function coordinatorCallStreamUrl(): string {
  const raw = process.env.VOICE_WS_URL || (process.env.BASE_URL || 'ws://localhost:3000').replace(/^http/, 'ws') + '/ws/voice';
  return raw.replace(/\/ws\/voice.*$/, '') + '/ws/coordinator-call';
}

export const coordinatorCallRoutes = Router();

/** Twilio fetches this when the coordinator answers → connect the media stream. */
coordinatorCallRoutes.all('/twiml', (req: Request, res: Response) => {
  if (!isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')) {
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    return;
  }
  const t = typeof req.query.t === 'string' ? req.query.t : typeof req.body?.t === 'string' ? req.body.t : undefined;
  const requestId = verifyCoordinatorCallToken(t);
  if (!requestId) {
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    return;
  }
  if (officePhoneNavMode() === 'on') {
    // Phone navigation: <Connect action> so the bridge can press keys, leave a
    // voicemail or hang up by closing the stream (routes/office-call.ts).
    res.type('text/xml').send(officeCallTwiml({ rail: 'coordinator', taskId: requestId }));
    return;
  }
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${escapeXml(coordinatorCallStreamUrl())}">
      <Parameter name="requestId" value="${escapeXml(requestId)}" />
    </Stream>
  </Connect>
</Response>`;
  res.type('text/xml').send(twiml);
});

/** Twilio call-status callback → finalize (transcript extraction) or retry ladder. */
coordinatorCallRoutes.all('/status', async (req: Request, res: Response) => {
  const t = typeof req.query.t === 'string' ? req.query.t : typeof req.body?.t === 'string' ? req.body.t : undefined;
  const requestId = verifyCoordinatorCallToken(t);
  const callStatus = String(req.body?.CallStatus ?? req.query.CallStatus ?? '');
  res.status(204).end();
  // The answering-machine verdict (no CallStatus) goes to the live call's line
  // tracker when phone navigation runs; it never changes the call itself.
  if (requestId && typeof req.body?.AnsweredBy === 'string' && typeof req.body?.CallSid === 'string') {
    officeCallRegistry.deliverAmd(req.body.CallSid, req.body.AnsweredBy);
  }
  if (!requestId || !callStatus) return;
  // The live bridge is writing this attempt's outcome; don't write a second one.
  // (Only this write is skipped: the supervision status below is the phone
  // system's own record of the call and always applies.)
  if (!officeCallRegistry.isFinalizing(requestId)) {
    try {
      await handleCoordinatorCallStatus(requestId, callStatus);
    } catch (error) {
      logger.error('Coordinator call status handling failed', error, { requestId });
    }
  }
  // Live call supervision: the authoritative telephony status for a SUPERVISED
  // call (matched by CallSid AND this token's work item). Off, or an
  // unsupervised call: nothing happens. Never throws.
  if (isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION')) {
    try {
      const { handleSupervisedTelephonyStatus } = await import('../lib/call-supervision/telephony');
      const { defaultTelephonyStatusDeps } = await import('../lib/call-supervision/runtime');
      await handleSupervisedTelephonyStatus(
        { callSid: req.body?.CallSid ?? req.query.CallSid, status: callStatus, workItemId: requestId },
        defaultTelephonyStatusDeps()
      );
    } catch (error) {
      // The response is already sent; a failure here must never become an unhandled rejection.
      logger.error('Supervised call status handling failed', error instanceof Error ? { name: error.name } : undefined, { requestId });
    }
  }
});
