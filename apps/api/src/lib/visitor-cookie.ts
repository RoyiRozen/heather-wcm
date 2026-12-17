/**
 * Server-issued visitor cookie.
 *
 * Fixes H2: the previous design accepted an arbitrary `visitorId` string from
 * the client (query string or body). Anyone could then:
 *   - guess or steal another visitor's UUID and read their /conversations, OR
 *   - rotate visitorIds indefinitely to bypass per-visitor rate limits.
 *
 * Design:
 *   - On every HTTP request to /api/chat/*, if there is no valid `heather_vid`
 *     cookie, we mint one and set it as HttpOnly, Secure, SameSite=Lax, signed
 *     with COOKIE_SIGNING_SECRET via HMAC-SHA256.
 *   - The value is: <uuid>.<base64url(hmac)>
 *   - The ONLY place we accept a client-supplied visitorId is during
 *     `/api/auth/register`, purely to migrate legacy localStorage IDs to a
 *     real account (already length-validated in auth.ts).
 *   - For EVERY other chat-facing request, we derive the visitorId server-side
 *     from the signed cookie.
 */

import { getJwtSecret } from '../../../../packages/common/src/auth';
import crypto from 'crypto';
import type { Request, Response } from 'express';


const COOKIE_NAME = 'heather_vid';
const COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000; // 1 year

function getSigningSecret(): string {
  // Security review 2026-11-16: falls back to the JWT secret, which throws on a
  // deployed server rather than signing with a published default.
  return (process.env.COOKIE_SIGNING_SECRET?.trim() ? process.env.COOKIE_SIGNING_SECRET : undefined) || getJwtSecret();
}

function sign(value: string): string {
  return crypto
    .createHmac('sha256', getSigningSecret())
    .update(value)
    .digest('base64url');
}

function buildCookieValue(visitorId: string): string {
  return `${visitorId}.${sign(visitorId)}`;
}

export function parseVisitorCookie(raw: string | undefined): string | null {
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const id = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);

  const expected = sign(id);
  // timingSafeEqual requires equal-length buffers
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(sig);
  if (expectedBuf.length !== providedBuf.length) return null;
  if (!crypto.timingSafeEqual(expectedBuf, providedBuf)) return null;

  if (id.length > 100) return null;
  return id;
}

/**
 * Returns the visitorId for this request, minting and setting a fresh cookie
 * if one is not present or is tampered with. Safe to call on every request.
 */
export function ensureVisitorCookie(req: Request, res: Response): string {
  // cookie-parser populates req.cookies, but we defensively parse the raw header
  // too in case the middleware isn't mounted (e.g., tests).
  const fromParser = (req as Request & { cookies?: Record<string, string> }).cookies?.[COOKIE_NAME];
  const fromHeader = parseCookieHeader(req.headers.cookie, COOKIE_NAME);
  const raw = fromParser || fromHeader;

  const existing = parseVisitorCookie(raw);
  if (existing) {
    return existing;
  }

  const fresh = crypto.randomUUID();
  const value = buildCookieValue(fresh);
  res.cookie(COOKIE_NAME, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: COOKIE_MAX_AGE_MS,
    path: '/',
  });
  return fresh;
}

/**
 * Read-only variant: returns the visitorId if the cookie is valid, null otherwise.
 * Use this in places where you do NOT want to mint a new cookie (e.g., inside
 * middleware ordering where setting headers is not safe).
 */
export function readVisitorCookie(req: Request): string | null {
  const fromParser = (req as Request & { cookies?: Record<string, string> }).cookies?.[COOKIE_NAME];
  const fromHeader = parseCookieHeader(req.headers.cookie, COOKIE_NAME);
  return parseVisitorCookie(fromParser || fromHeader);
}

function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  const parts = header.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

export const VISITOR_COOKIE_NAME = COOKIE_NAME;
