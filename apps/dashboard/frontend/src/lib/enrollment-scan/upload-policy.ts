/**
 * Enrollment scan: upload queue rules (PLAN section 3.15). Pure; no DOM.
 */
import type { LocalPageError } from './types';

/** At most this many page uploads run at once. */
export const UPLOAD_CONCURRENCY = 2;
/**
 * Nov 6, 2026 (slow ED Wi-Fi): after a network failure the rest of the scan
 * uploads one page at a time, so two uploads never share a weak connection.
 */
export const SLOW_NETWORK_CONCURRENCY = 1;
/**
 * Wait before the 2nd to the 6th attempt. Spread over about a minute so a
 * Wi-Fi drop of 10 to 30 seconds is ridden out instead of failing the page.
 */
export const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000] as const;
/** Attempts per page, the first included. */
export const MAX_UPLOAD_ATTEMPTS = 6;
/**
 * While the device says it is offline, wait this long at most for the
 * connection to come back before trying (the wait uses no attempt).
 */
export const OFFLINE_WAIT_MAX_MS = 120000;
/** Poll the scan this often while a page is still being read by an earlier request. */
export const POLL_READING_MS = 3000;
/** Give up polling after this long; pages still reading fail locally as `interrupted`. */
export const POLL_READING_MAX_MS = 90000;
/** The server's per-page limit (multer, 8 MB). A photo that cannot be shrunk and is bigger fails locally. */
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/**
 * Whether a failed upload is tried again. `attempt` is how many attempts were
 * made so far (1 after the first failure). Only a network error or timeout
 * (`status` null) or a server error (500 and above), and only while
 * `attempt < MAX_UPLOAD_ATTEMPTS`. Never a 4xx, 401 included.
 */
export function shouldRetry(input: { status: number | null; attempt: number }): boolean {
  if (input.attempt >= MAX_UPLOAD_ATTEMPTS) return false;
  if (input.status === null) return true;
  return input.status >= 500;
}

/** The wait before the next attempt after `attempt` attempts (1 gives 2000, then 5000, 10000, 20000, 30000). */
export function retryDelayMs(attempt: number): number {
  const index = Math.min(Math.max(attempt, 1), RETRY_DELAYS_MS.length) - 1;
  return RETRY_DELAYS_MS[index];
}

/** The local page error for a refused upload. */
export function localErrorFor(input: { status: number | null; code: string | null }): LocalPageError {
  switch (input.status) {
    case 401: return 'signed_out';
    case 409:
      if (input.code === 'SCAN_BUSY') return 'busy';
      if (input.code === 'SCAN_CLOSED') return 'closed';
      if (input.code === 'PAGE_LIMIT') return 'page_limit';
      if (input.code === 'UPLOAD_LIMIT') return 'upload_limit';
      return 'network';
    case 410: return 'expired';
    case 413: return 'too_large';
    case 415: return 'unsupported_type';
    case 429: return 'rate_limited';
    default: return 'network';
  }
}

/** Waits before the 2nd to the 5th try of a discard the server refused as busy (Start over during a read). */
export const DISCARD_RETRY_DELAYS_MS = [3000, 10000, 30000, 60000] as const;
/** Waits before the 2nd to the 4th try of deleting a removed page that is still active on the server. */
export const CLEANUP_RETRY_DELAYS_MS = [3000, 10000, 30000] as const;

/**
 * Whether a refused discard is tried again. `attempt` is how many tries were
 * made so far. A busy scan (409 SCAN_BUSY: it is being read or attached), a
 * network error or a server error is retried while tries remain; a gone or
 * closed scan (404, 410, 409 SCAN_CLOSED) or any other 4xx is not.
 */
export function shouldRetryDiscard(input: { status: number | null; code: string | null; attempt: number }): boolean {
  if (input.attempt > DISCARD_RETRY_DELAYS_MS.length) return false;
  if (input.status === null || input.status >= 500) return true;
  return input.status === 409 && input.code === 'SCAN_BUSY';
}

/** A delete answered 404 means the page (or scan) is already gone: nothing is left to remove. */
export function deleteLeftNothing(status: number | null): boolean {
  return status === 404;
}

/** The scan expired on the server (410): forget it and start a fresh one. */
export function isExpired(status: number | null): boolean {
  return status === 410;
}

/** The part of `crypto` this module uses (injectable for tests). */
export interface UuidSource {
  randomUUID?: () => string;
  getRandomValues?: <T extends ArrayBufferView | null>(array: T) => T;
}

function hex(byte: number): string {
  return byte.toString(16).padStart(2, '0');
}

/**
 * A new client page id: `crypto.randomUUID()`, else a v4 uuid built from
 * `crypto.getRandomValues`, else (very old browsers only) from Math.random.
 */
export function newClientPageId(source: UuidSource | undefined = globalThis.crypto as UuidSource | undefined): string {
  if (source && typeof source.randomUUID === 'function') return source.randomUUID();
  const bytes = new Uint8Array(16);
  if (source && typeof source.getRandomValues === 'function') {
    source.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = Array.from(bytes, hex).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
