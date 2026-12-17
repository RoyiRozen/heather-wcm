/**
 * Connection service (Consumer Heather, Wave 2): the one place tools go to
 * get a usable access token for a provider. Handles refresh, the 7-day
 * testing-mode expiry (invalid_grant → row expired + tokens wiped → the caller
 * asks the user to reconnect), and Oura's static personal token.
 *
 * Tools never touch tokens directly; they call `withGoogleAccessToken` /
 * `getOuraToken` and get a `ConnectionUnavailable` result they can turn into
 * a plain-English "connect your email" message.
 */

import { createLogger } from '../../../../../packages/common/src/logger';
import {
  consumerConnectionRepository,
  GOOGLE_PROVIDERS,
} from '../../../../../packages/storage/src/repositories/consumer-connection-repository';
import type { ConsumerConnectionProvider } from '../../../../../packages/storage/src/db';
import {
  GoogleAuthError,
  loadGoogleOAuthConfig,
  refreshAccessToken,
  type FetchLike,
} from './google-client';

const logger = createLogger('connection-service');

export type ConnectionUnavailableReason =
  | 'not_connected'
  | 'expired'
  | 'not_configured'
  | 'error';

export class ConnectionUnavailable extends Error {
  constructor(
    public readonly provider: ConsumerConnectionProvider,
    public readonly reason: ConnectionUnavailableReason,
    message?: string
  ) {
    super(message ?? `${provider} connection unavailable (${reason})`);
    this.name = 'ConnectionUnavailable';
  }
}

/** Refresh when the access token has < 2 minutes left. */
const REFRESH_SKEW_MS = 2 * 60 * 1000;

/**
 * Resolve a valid Google access token for the patient, refreshing when needed.
 * Google providers share one grant, so a refresh updates every google-family
 * row for the patient.
 */
export async function getGoogleAccessToken(
  patientId: string,
  provider: Extract<ConsumerConnectionProvider, 'gmail' | 'google_calendar'>,
  opts?: { fetchImpl?: FetchLike; now?: Date }
): Promise<string> {
  const now = opts?.now ?? new Date();
  const tokens = await consumerConnectionRepository.getTokens(patientId, provider);
  if (!tokens || !tokens.accessToken) {
    const row = await consumerConnectionRepository.findByPatientAndProvider(patientId, provider);
    throw new ConnectionUnavailable(provider, row?.status === 'expired' ? 'expired' : 'not_connected');
  }
  const fresh = tokens.expiresAt ? tokens.expiresAt.getTime() - now.getTime() > REFRESH_SKEW_MS : true;
  if (fresh) return tokens.accessToken;

  if (!tokens.refreshToken) {
    await consumerConnectionRepository.markStatus(tokens.connection.id, 'expired', {
      error: 'access token expired and no refresh token stored',
      at: now,
    });
    throw new ConnectionUnavailable(provider, 'expired');
  }
  const config = loadGoogleOAuthConfig();
  if (!config) throw new ConnectionUnavailable(provider, 'not_configured');

  try {
    const refreshed = await refreshAccessToken(config, tokens.refreshToken, {
      fetchImpl: opts?.fetchImpl,
      now,
    });
    // Update every google-family row (shared grant).
    for (const p of GOOGLE_PROVIDERS) {
      const row = await consumerConnectionRepository.findByPatientAndProvider(patientId, p);
      if (row && row.status === 'connected') {
        await consumerConnectionRepository.updateTokens(
          row.id,
          { accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken, expiresAt: refreshed.expiresAt },
          now
        );
      }
    }
    return refreshed.accessToken;
  } catch (error) {
    if (error instanceof GoogleAuthError && error.code === 'invalid_grant') {
      // Testing-mode 7-day expiry or user revoked at Google → ask to reconnect.
      for (const p of GOOGLE_PROVIDERS) {
        const row = await consumerConnectionRepository.findByPatientAndProvider(patientId, p);
        if (row) await consumerConnectionRepository.markStatus(row.id, 'expired', { error: 'invalid_grant', at: now });
      }
      logger.warn('Google grant expired; connection marked expired', { patientId, provider });
      throw new ConnectionUnavailable(provider, 'expired');
    }
    logger.error('Google token refresh failed', error, { patientId, provider });
    throw new ConnectionUnavailable(provider, 'error', error instanceof Error ? error.message : String(error));
  }
}

/** Oura personal access tokens don't expire on a schedule; just fetch it. */
export async function getOuraToken(patientId: string): Promise<string> {
  const tokens = await consumerConnectionRepository.getTokens(patientId, 'oura');
  if (!tokens?.accessToken) throw new ConnectionUnavailable('oura', 'not_connected');
  return tokens.accessToken;
}

/**
 * Plain-English line for a tool result when a connection is missing, plus the
 * connect link Heather can text. `connectUrl` is the consumer-web connections
 * step (the API's OAuth start needs the user's JWT, so the web app brokers it).
 */
export function describeUnavailable(err: ConnectionUnavailable, connectUrl: string): string {
  const label =
    err.provider === 'gmail'
      ? 'email'
      : err.provider === 'google_calendar'
        ? 'calendar'
        : err.provider === 'oura'
          ? 'Oura ring'
          : err.provider;
  switch (err.reason) {
    case 'expired':
      return `Their ${label} connection expired and needs a quick reconnect: ${connectUrl}`;
    case 'not_configured':
      return `The ${label} connector is not set up on this server yet.`;
    case 'error':
      return `Could not reach their ${label} right now (${err.message}). Try again shortly.`;
    case 'not_connected':
    default:
      return `Their ${label} is not connected yet. Offer the connect link: ${connectUrl}`;
  }
}
