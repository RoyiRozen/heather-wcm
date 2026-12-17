/**
 * FEATURE_DISCHARGE_PHOTOS: the ONLY way to fetch Twilio media (plan 3.6).
 * The URL is checked BEFORE any credential is attached: https, host exactly
 * api.twilio.com, path under /2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/.
 * Redirects never carry Authorization and never go to an IP literal or
 * localhost. 5 MB cap (content-length and while
 * streaming), 15 s timeout. Never logs or returns the URL.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { FETCH_TIMEOUT_MS, MAX_PHOTO_BYTES } from '../../../../../packages/triage/src/discharge-photos/types';
import { isTelephonyOff } from '../../../../../packages/common/src/telephony-mode';

export type MediaFetchErrorCode = 'untrusted_host' | 'too_large' | 'fetch_failed' | 'not_configured';

export class MediaFetchError extends Error {
  readonly code: MediaFetchErrorCode;
  readonly retryable: boolean;
  constructor(code: MediaFetchErrorCode, retryable: boolean) {
    super(code);
    this.name = 'MediaFetchError';
    this.code = code;
    this.retryable = retryable;
  }
}

const TWILIO_HOST = 'api.twilio.com';
const MAX_REDIRECTS = 3;

/**
 * True only for https://api.twilio.com/2010-04-01/Accounts/<accountSid>/...
 * with no port, no user info. Checked before any credential is attached.
 */
export function isTrustedTwilioMediaUrl(url: string, accountSid: string): boolean {
  if (typeof url !== 'string' || !accountSid) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname !== TWILIO_HOST || parsed.host !== TWILIO_HOST) return false;
  if (parsed.username || parsed.password) return false;
  return parsed.pathname.startsWith(`/2010-04-01/Accounts/${accountSid}/`);
}

/**
 * A redirect target we refuse outright: an IP literal (v4 or v6; the URL
 * parser already turns `0x7f.1` or `2130706433` into dotted form) or
 * localhost. Twilio's signed storage is always a DNS name.
 */
export function isRefusedRedirectHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return true;
  return isIP(host) !== 0;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const body = res.body;
  if (!body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new MediaFetchError('too_large', false);
    return buf;
  }
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new MediaFetchError('too_large', false);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Fetch one inbound MMS image from Twilio. Throws MediaFetchError:
 * `not_configured` (no Twilio credentials), `untrusted_host` (anything but
 * this account's Twilio media path, before credentials are attached),
 * `too_large`, `fetch_failed` (retryable on network errors, timeouts, 429 and
 * 5xx). Redirects are followed by hand, with no Authorization header.
 */
export async function fetchTwilioMediaSafely(
  url: string,
  opts?: { maxBytes?: number; accountSid?: string; authToken?: string; timeoutMs?: number; fetchImpl?: typeof fetch }
): Promise<{ buffer: Buffer; contentType: string; byteSize: number; sha256: string }> {
  // Phone off (TELEPHONY=off, wcm-pilot): nothing is fetched from Twilio.
  if (isTelephonyOff()) throw new MediaFetchError('not_configured', false);
  const accountSid = opts?.accountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '';
  const authToken = opts?.authToken ?? process.env.TWILIO_AUTH_TOKEN ?? '';
  if (!accountSid || !authToken) throw new MediaFetchError('not_configured', false);
  if (!isTrustedTwilioMediaUrl(url, accountSid)) throw new MediaFetchError('untrusted_host', false);

  const maxBytes = opts?.maxBytes ?? MAX_PHOTO_BYTES;
  const timeoutMs = opts?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const fetchImpl = opts?.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  try {
    let current = url;
    let headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
    };
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      res = await fetchImpl(current, { method: 'GET', headers, redirect: 'manual', signal: controller.signal });
      if (!isRedirect(res.status)) break;
      const location = res.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) throw new MediaFetchError('fetch_failed', false);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new MediaFetchError('fetch_failed', false);
      }
      if (next.protocol !== 'https:') throw new MediaFetchError('untrusted_host', false);
      if (isRefusedRedirectHost(next.hostname)) throw new MediaFetchError('untrusted_host', false);
      // The signed storage URL needs no credential; never send ours past Twilio.
      headers = {};
      current = next.toString();
      await res.body?.cancel().catch(() => undefined);
    }
    if (!res) throw new MediaFetchError('fetch_failed', true);

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      const retryable = res.status === 429 || res.status >= 500;
      throw new MediaFetchError('fetch_failed', retryable);
    }

    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new MediaFetchError('too_large', false);
    }

    const buffer = await readCapped(res, maxBytes);
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    return {
      buffer,
      contentType,
      byteSize: buffer.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    };
  } catch (error) {
    if (error instanceof MediaFetchError) throw error;
    // Network errors and the timeout abort: transient. The raw message is never kept (it may hold the URL).
    throw new MediaFetchError('fetch_failed', true);
  } finally {
    clearTimeout(timer);
  }
}
