/**
 * Tester workflow: the signed session token a tester's browser keeps.
 *
 * Every request after sign-up carries it; it names one tester session and
 * nothing else. The signing key is derived from JWT_SECRET with a fixed label,
 * so this token is never accepted as a user session token (or the reverse).
 */
import { createHmac } from 'crypto';
import jwt from 'jsonwebtoken';

const PURPOSE = 'tester_session';
export const TESTER_TOKEN_TTL_SECONDS = 14 * 24 * 60 * 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function key(): string {
  const base = process.env.JWT_SECRET || 'your-secret-key-change-in-production';
  return createHmac('sha256', base).update('medcomm:tester-workflow:session-token:v1').digest('hex');
}

export function signTesterToken(testerSessionId: string, opts: { ttlSeconds?: number } = {}): string {
  return jwt.sign({ tsid: testerSessionId, purpose: PURPOSE }, key(), {
    expiresIn: opts.ttlSeconds ?? TESTER_TOKEN_TTL_SECONDS,
    algorithm: 'HS256',
  });
}

/** The tester session id a token names, or null when it is not a valid tester token. */
export function verifyTesterToken(token: unknown): string | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return null;
  try {
    const decoded = jwt.verify(token, key(), { algorithms: ['HS256'] }) as { tsid?: unknown; purpose?: unknown };
    if (decoded.purpose !== PURPOSE) return null;
    return typeof decoded.tsid === 'string' && UUID_RE.test(decoded.tsid) ? decoded.tsid : null;
  } catch {
    return null;
  }
}
