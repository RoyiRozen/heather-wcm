/**
 * Live call supervision: the signed media-stream token for a SUPERVISED call.
 *
 * The existing coordinator flow signs only the TwiML/status URLs (the `t`
 * token); the media stream itself carries a bare requestId parameter. A
 * supervised call feeds a live transcript to clinicians and accepts care-team
 * answers, so its stream must prove it belongs to that call: the TwiML adds a
 * short-lived token bound to the supervised call id, its work item and (when
 * known) the Twilio call SID, and the bridge refuses supervision without it.
 * Unsupervised calls are unchanged (no parameter, no check).
 *
 * The signing key is derived from JWT_SECRET with a fixed label, so this token
 * can never be accepted as a user session token or a coordinator `t` token.
 */
import { getJwtSecret } from '../../../../../packages/common/src/auth';
import { createHmac } from 'crypto';
import jwt from 'jsonwebtoken';

const PURPOSE = 'supervised_call_stream';
export const STREAM_TOKEN_TTL_SECONDS = 10 * 60;

function key(): string {
  const base = getJwtSecret();
  return createHmac('sha256', base).update('medcomm:call-supervision:stream-token:v1').digest('hex');
}

export interface StreamTokenClaims {
  callId: string;
  workItemId: string;
  callSid: string | null;
}

export function signSupervisedStreamToken(claims: StreamTokenClaims, opts: { ttlSeconds?: number } = {}): string {
  return jwt.sign({ cid: claims.callId, wid: claims.workItemId, sid: claims.callSid ?? null, purpose: PURPOSE }, key(), {
    expiresIn: opts.ttlSeconds ?? STREAM_TOKEN_TTL_SECONDS,
    algorithm: 'HS256',
  });
}

/**
 * Verify a stream token against what the stream says about itself. The call
 * SID in the token, when present, must equal the stream's call SID.
 */
export function verifySupervisedStreamToken(
  token: unknown,
  expected: { callId: string; workItemId: string; callSid: string | null }
): boolean {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  try {
    const decoded = jwt.verify(token, key(), { algorithms: ['HS256'] }) as { cid?: string; wid?: string; sid?: string | null; purpose?: string };
    if (decoded.purpose !== PURPOSE) return false;
    if (decoded.cid !== expected.callId || decoded.wid !== expected.workItemId) return false;
    if (decoded.sid && decoded.sid !== expected.callSid) return false;
    return true;
  } catch {
    return false;
  }
}
