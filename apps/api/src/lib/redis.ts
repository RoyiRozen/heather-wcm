/**
 * Upstash Redis client (REST).
 *
 * Used by:
 *   - chat-session-store.ts (C4: move per-session chat state out of process memory
 *     so it survives restarts and is consistent across replicas)
 *   - rate-limit middleware (C4/H2: correct rate limits across replicas)
 *   - per-session token budgets (H1)
 *
 * Dev fallback: if UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not
 * configured, we return null and callers transparently fall back to an
 * in-memory Map. We log a loud warning so this never ships unnoticed.
 */

import { Redis } from '@upstash/redis';
import { createLogger } from '../../../../packages/common/src/logger';
import { isWcmPilotRuntime } from './pilot-runtime';

const logger = createLogger('redis');

let cachedClient: Redis | null | undefined;
let warnedAboutMissingConfig = false;

export function getRedisClient(): Redis | null {
  if (cachedClient !== undefined) {
    return cachedClient;
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (isWcmPilotRuntime()) {
    if (!warnedAboutMissingConfig) {
      warnedAboutMissingConfig = true;
      logger.info(
        'Using the supported single-task in-memory rate-limit mode for the wcm-pilot runtime.'
      );
    }
    cachedClient = null;
    return null;
  }

  if (!url || !token) {
    if (!warnedAboutMissingConfig) {
      warnedAboutMissingConfig = true;
      logger.warn(
        'Upstash Redis env vars are missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN). ' +
          'Falling back to in-memory state. This is acceptable ONLY for local dev. ' +
          'Production MUST configure Upstash so rate limits + chat sessions are consistent ' +
          'across replicas.'
      );
    }
    cachedClient = null;
    return null;
  }

  cachedClient = new Redis({ url, token });
  logger.info('Upstash Redis client initialized');
  return cachedClient;
}

export function isRedisConfigured(): boolean {
  return (
    !isWcmPilotRuntime() &&
    !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
  );
}
