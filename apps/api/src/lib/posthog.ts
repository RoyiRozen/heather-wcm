import { PostHog } from 'posthog-node';
import { createLogger } from '../../../../packages/common/src/logger';
import { isWcmPilotRuntime } from './pilot-runtime';

const logger = createLogger('posthog');

/**
 * PostHog client with graceful degradation.
 *
 * The underlying posthog-node client throws synchronously from its constructor
 * if you pass an empty API key. That would kill the server at import time on
 * any environment where POSTHOG_API_KEY is not configured (e.g. local dev,
 * preview deploys, or a misconfigured Railway service). To keep the API
 * resilient we return a no-op stub when the key is missing or initialization
 * fails, and log a single warning.
 */

type PostHogLike = Pick<PostHog, 'capture' | 'captureException' | 'identify' | 'shutdown'>;

function createNoopClient(): PostHogLike {
  return {
    capture: () => undefined as unknown as ReturnType<PostHog['capture']>,
    captureException: () => undefined as unknown as ReturnType<PostHog['captureException']>,
    identify: () => undefined as unknown as ReturnType<PostHog['identify']>,
    shutdown: async () => undefined,
  };
}

function createClient(): PostHogLike {
  if (isWcmPilotRuntime()) {
    logger.info('PostHog disabled by the wcm-pilot runtime contract.');
    return createNoopClient();
  }
  const apiKey = process.env.POSTHOG_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    logger.warn('POSTHOG_API_KEY not set — PostHog instrumentation disabled (no-op stub in use).');
    return createNoopClient();
  }

  try {
    return new PostHog(apiKey, {
      host: process.env.POSTHOG_HOST,
      enableExceptionAutocapture: true,
    });
  } catch (error) {
    logger.error(
      'Failed to initialize PostHog client — falling back to no-op stub.',
      error instanceof Error ? error : new Error(String(error))
    );
    return createNoopClient();
  }
}

const posthog: PostHogLike = createClient();

export default posthog;
