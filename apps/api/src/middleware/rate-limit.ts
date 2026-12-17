/**
 * Distributed rate-limit middleware (C4 + H2).
 *
 * Previously the public chat route kept rate-limit counters in a Map. That was
 * broken three ways:
 *   1. Counters reset on deploy and were per-instance (so 30/min scaled with
 *      replica count).
 *   2. The key fell back to `session.id`, which a caller could rotate freely
 *      to bypass the limit entirely.
 *   3. `req.ip` could be spoofed because Express did not have `trust proxy`
 *      configured (fixed in server.ts as part of H2).
 *
 * This middleware:
 *   - Uses Upstash sliding-window rate limit when Redis is configured.
 *   - Falls back to an in-memory fixed-window limiter for local dev.
 *   - Derives the identity key ONLY from trusted sources:
 *        userId (JWT)  >  signed visitor cookie  >  sha256(ip + UA)
 *     Never from a client-supplied body/query field.
 *   - Returns 429 with a Retry-After hint on breach.
 */

import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { Ratelimit } from '@upstash/ratelimit';
import { getRedisClient } from '../lib/redis';
import { readVisitorCookie } from '../lib/visitor-cookie';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('rate-limit');

interface RateLimitConfig {
  /** Logical name, used as the Redis key prefix. */
  name: string;
  /** Max requests per window. */
  max: number;
  /** Sliding window, seconds. */
  windowSeconds: number;
}

interface BucketState {
  count: number;
  resetAt: number;
}

// In-memory fallback store (dev only). Keyed by `${name}:${identity}`.
const memoryBuckets = new Map<string, BucketState>();

function identityFromRequest(req: Request): string {
  const userId = (req as Request & { user?: { id: string } }).user?.id;
  if (userId) return `u:${userId}`;

  const visitor = readVisitorCookie(req);
  if (visitor) return `v:${visitor}`;

  // Last resort — hash ip+UA so we don't log raw IPs in our rate-limit keys.
  // req.ip is only trustworthy because server.ts sets `trust proxy`.
  const ip = req.ip || 'unknown';
  const ua = req.get('user-agent') || 'unknown';
  const hash = crypto.createHash('sha256').update(`${ip}::${ua}`).digest('base64url').slice(0, 24);
  return `ip:${hash}`;
}

function memoryCheck(key: string, cfg: RateLimitConfig) {
  const now = Date.now();
  const windowMs = cfg.windowSeconds * 1000;
  const existing = memoryBuckets.get(key);
  if (!existing || now > existing.resetAt) {
    memoryBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: cfg.max - 1, resetInMs: windowMs };
  }
  if (existing.count >= cfg.max) {
    return { allowed: false, remaining: 0, resetInMs: Math.max(0, existing.resetAt - now) };
  }
  existing.count += 1;
  return {
    allowed: true,
    remaining: cfg.max - existing.count,
    resetInMs: Math.max(0, existing.resetAt - now),
  };
}

export function createRateLimiter(cfg: RateLimitConfig) {
  // Build the Upstash limiter lazily so getRedisClient() isn't called at import
  // time (helpful for tests).
  let upstash: Ratelimit | null | undefined;

  function getUpstash(): Ratelimit | null {
    if (upstash !== undefined) return upstash;
    const redis = getRedisClient();
    if (!redis) {
      upstash = null;
      return null;
    }
    upstash = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(cfg.max, `${cfg.windowSeconds} s`),
      prefix: `rl:${cfg.name}`,
      analytics: false,
    });
    return upstash;
  }

  return async function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    try {
      const identity = identityFromRequest(req);
      const key = `${cfg.name}:${identity}`;

      const limiter = getUpstash();
      let allowed: boolean;
      let resetInMs: number;
      let remaining: number;

      if (limiter) {
        const result = await limiter.limit(key);
        allowed = result.success;
        resetInMs = Math.max(0, result.reset - Date.now());
        remaining = result.remaining;
      } else {
        const result = memoryCheck(key, cfg);
        allowed = result.allowed;
        resetInMs = result.resetInMs;
        remaining = result.remaining;
      }

      res.setHeader('X-RateLimit-Limit', String(cfg.max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining)));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetInMs / 1000)));

      if (!allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(resetInMs / 1000))));
        res.status(429).json({
          error: `Too many requests. Try again in ${Math.max(1, Math.ceil(resetInMs / 1000))}s.`,
        });
        return;
      }

      next();
    } catch (error) {
      logger.error('Rate limiter failed open', error);
      // Fail-open is better than locking users out if Redis blips; breaches are
      // still capped by upstream infra (Railway / Vercel). Error is logged.
      next();
    }
  };
}

// Pre-built limiters used across the chat surface.
export const chatMessageRateLimit = createRateLimiter({
  name: 'chat_msg',
  max: 30,
  windowSeconds: 60,
});

export const chatSessionRateLimit = createRateLimiter({
  name: 'chat_session',
  max: 20,
  windowSeconds: 60,
});

export const chatContactRateLimit = createRateLimiter({
  name: 'chat_contact',
  max: 10,
  windowSeconds: 60,
});

export const chatWaitlistRateLimit = createRateLimiter({
  name: 'chat_waitlist',
  max: 10,
  windowSeconds: 60,
});

export const chatMediaRateLimit = createRateLimiter({
  name: 'chat_media',
  max: 60,
  windowSeconds: 60,
});

export const chatConversationsRateLimit = createRateLimiter({
  name: 'chat_list',
  max: 30,
  windowSeconds: 60,
});

// Pre-built limiters for the remaining public/unauthenticated surface.
export const authRateLimit = createRateLimiter({ name: 'auth', max: 10, windowSeconds: 60 });
export const publicLeadRateLimit = createRateLimiter({ name: 'public_lead', max: 5, windowSeconds: 3600 });
export const publicApiRateLimit = createRateLimiter({ name: 'public_api', max: 60, windowSeconds: 60 });
// Security review 2026-11-16: the public opt-in form texts the number it is given.
export const publicEnrollRateLimit = createRateLimiter({ name: 'public_enroll', max: 5, windowSeconds: 3600 });
// Generous flood backstop only
export const twilioWebhookRateLimit = createRateLimiter({ name: 'twilio_hook', max: 300, windowSeconds: 60 });
