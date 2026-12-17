import type { NextFunction, Request, Response } from 'express';
import twilio from 'twilio';
import { createLogger } from '../../../../packages/common/src/logger';
import { isWcmPilotRuntime } from '../lib/pilot-runtime';
import {
  isDischargePhotosEnabled,
  isPhotoTextSignatureRequired,
  isYesKeyword,
} from '../../../../packages/triage/src/discharge-photos/eligibility';

const logger = createLogger('twilio-signature');

export function buildCanonicalWebhookUrl(
  originalUrl: string,
  baseUrl: string
): string {
  return new URL(originalUrl, `${baseUrl.replace(/\/+$/, '')}/`).toString();
}

function firstHeaderValue(value: string | undefined): string | undefined {
  const first = value?.split(',')[0]?.trim();
  return first || undefined;
}

/**
 * The URLs Twilio may have signed: BASE_URL's, then the one this request came
 * in on (forwarded host/proto, as Vercel and Railway set them), so a webhook
 * pointed at the other host still validates. Either still needs the auth
 * token's HMAC, so the second URL adds no way in.
 */
function candidateWebhookUrls(req: Request, baseUrl: string | undefined): string[] {
  const urls: string[] = [];
  if (baseUrl) urls.push(buildCanonicalWebhookUrl(req.originalUrl, baseUrl));
  const host = firstHeaderValue(req.header('x-forwarded-host')) ?? req.header('host');
  const proto = firstHeaderValue(req.header('x-forwarded-proto')) ?? req.protocol ?? 'https';
  if (host) {
    const url = buildCanonicalWebhookUrl(req.originalUrl, `${proto}://${host}`);
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

export type TwilioSignatureMode = 'enforce' | 'log' | 'off';

/**
 * How Twilio callbacks are checked (security review, 2026-11-16).
 *
 * wcm-pilot always enforces. Everywhere else TWILIO_SIGNATURE_MODE decides:
 * - `enforce` (default): refuse a missing or invalid signature with 403.
 *   Production has enforced since Nov 17, 2026 (TWILIO_SIGNATURE_REQUIRED),
 *   so the default stays enforce: a merge must never reopen forged callbacks.
 * - `log`: check every callback and log the ones that would be refused
 *   (`twilio_signature.would_reject`), but let them through. For diagnosing
 *   a webhook-URL mismatch only.
 * - `off`: no check (local development only).
 *
 * The Nov 17 switch still works: TWILIO_SIGNATURE_REQUIRED=false (or 0 / off)
 * means `off` when TWILIO_SIGNATURE_MODE is not set.
 */
export function resolveTwilioSignatureMode(): TwilioSignatureMode {
  if (isWcmPilotRuntime()) return 'enforce';
  const raw = process.env.TWILIO_SIGNATURE_MODE?.trim().toLowerCase();
  if (raw === 'enforce' || raw === 'log' || raw === 'off') return raw;
  const legacy = process.env.TWILIO_SIGNATURE_REQUIRED?.trim().toLowerCase();
  if (legacy === 'false' || legacy === '0' || legacy === 'off') return 'off';
  return 'enforce';
}

export type TwilioSignatureCheck =
  | { valid: true }
  | {
      valid: false;
      reason: 'missing_signature' | 'missing_auth_token' | 'signature_mismatch';
      triedUrls: string[];
    };

/** Validate X-Twilio-Signature against every URL Twilio may have signed. */
export function checkTwilioSignature(req: Request): TwilioSignatureCheck {
  const signature = req.header('x-twilio-signature');
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const urls = candidateWebhookUrls(req, process.env.BASE_URL?.trim());
  if (!signature) return { valid: false, reason: 'missing_signature', triedUrls: urls };
  if (!authToken) return { valid: false, reason: 'missing_auth_token', triedUrls: urls };
  const params = req.body && typeof req.body === 'object' ? req.body : {};
  if (urls.some((url) => twilio.validateRequest(authToken, signature, url, params))) {
    return { valid: true };
  }
  return { valid: false, reason: 'signature_mismatch', triedUrls: urls };
}

function callbackIds(req: Request): { callSid?: string; messageSid?: string } {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  return {
    callSid: typeof body.CallSid === 'string' ? body.CallSid : undefined,
    messageSid: typeof body.MessageSid === 'string' ? body.MessageSid : undefined,
  };
}

/** Twilio's request signature on every public Twilio callback, in every profile. */
export function requireTwilioSignature(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const mode = resolveTwilioSignatureMode();
  if (mode === 'off') {
    next();
    return;
  }

  const check = checkTwilioSignature(req);
  if (check.valid) {
    next();
    return;
  }

  // MED-7: "inbound calls don't work" needs to say WHICH precondition failed.
  // A missing signature means something other than Twilio called this URL;
  // a mismatch is almost always BASE_URL or the forwarded host not matching
  // the URL configured in the Twilio console.
  const fields = {
    path: req.path,
    rejectionBranch: check.reason,
    signatureMode: mode,
    triedUrls: check.triedUrls,
    ...callbackIds(req),
  };
  if (mode === 'log') {
    logger.warn('Twilio callback signature would be refused (log mode)', {
      callflowEvent: 'twilio_signature.would_reject',
      ...fields,
    });
    next();
    return;
  }
  logger.warn('Rejected Twilio callback', {
    callflowEvent: 'twilio_signature.rejected',
    ...fields,
    hint: 'The signed URL must match the webhook URL configured in the Twilio console exactly',
  });
  res.status(403).send('Forbidden');
}

/** The pre-Nov-16 name, kept so existing mounts and tests keep working. */
export const requirePilotTwilioSignature = requireTwilioSignature;

/**
 * Discharge photos while the general check is not enforcing
 * (TWILIO_SIGNATURE_PHOTO_TEXTS on): an inbound text the photo lane acts on,
 * one with media or a bare YES that may answer Heather's photo ask, must carry
 * a valid Twilio signature even in log mode. Plain texts and calls are
 * untouched, so a URL mismatch can only refuse photo texts. When
 * requireTwilioSignature enforces, it has already checked every callback.
 */
export function requirePhotoTextTwilioSignature(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (
    resolveTwilioSignatureMode() === 'enforce' ||
    !isPhotoTextSignatureRequired() ||
    !isDischargePhotosEnabled()
  ) {
    next();
    return;
  }
  if (req.method !== 'POST' || req.path !== '/twilio/sms') {
    next();
    return;
  }
  const params = req.body && typeof req.body === 'object' ? req.body : {};
  const numMedia = Number.parseInt(String(params.NumMedia ?? '0'), 10);
  const hasMedia = (Number.isFinite(numMedia) && numMedia > 0) || typeof params.MediaUrl0 === 'string';
  if (!hasMedia && !isYesKeyword(typeof params.Body === 'string' ? params.Body : '')) {
    next();
    return;
  }

  const check = checkTwilioSignature(req);
  if (!check.valid) {
    logger.warn('Rejected unsigned photo text', {
      callflowEvent: 'discharge_photos.signature_rejected',
      path: req.path,
      rejectionBranch: check.reason,
      hasMedia,
      triedUrls: check.triedUrls,
      twilioSid: typeof params.MessageSid === 'string' ? params.MessageSid : undefined,
    });
    res.status(403).send('Forbidden');
    return;
  }
  next();
}
