import type { NextFunction, Request, Response } from 'express';
import twilio from 'twilio';
import { createLogger } from '../../../../packages/common/src/logger';
import { officeCallWebhookBase } from '../lib/office-call-webhook-base';
import { buildCanonicalWebhookUrl } from './twilio-signature';

const logger = createLogger('office-call-signature');

/**
 * Twilio's request signature, required on the office-call routes added in Nov
 * 2026 (the stream-ended action and the test office) in EVERY runtime, not only
 * wcm-pilot. Twilio signs the exact URL it requested, which for these routes is
 * on the voice host (VOICE_WS_URL), so that is the base validated against.
 * Fails closed: no auth token, no signature, or a mismatch is a 403.
 */
export function requireOfficeCallTwilioSignature(req: Request, res: Response, next: NextFunction): void {
  const signature = req.header('x-twilio-signature');
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!signature || !authToken) {
    logger.warn('Rejected unsigned office-call callback', {
      path: req.path,
      hasSignatureHeader: Boolean(signature),
      hasAuthToken: Boolean(authToken),
    });
    res.status(403).send('Forbidden');
    return;
  }
  const canonicalUrl = buildCanonicalWebhookUrl(req.originalUrl, officeCallWebhookBase());
  const params = req.body && typeof req.body === 'object' ? req.body : {};
  if (!twilio.validateRequest(authToken, signature, canonicalUrl, params)) {
    logger.warn('Rejected office-call callback with a bad signature', {
      path: req.path,
      hint: 'The webhook must be configured on the voice host (VOICE_WS_URL), the base these URLs are validated against.',
    });
    res.status(403).send('Forbidden');
    return;
  }
  next();
}
