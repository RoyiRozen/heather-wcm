/**
 * SMART Backend Services auth (client_credentials + signed JWT assertion).
 *
 *   1. token endpoint: explicit, else discovered from
 *      {base}/.well-known/smart-configuration
 *   2. client assertion: RS384, iss = sub = client_id, aud = token endpoint,
 *      exp <= now + 300 s (we use 240 s), random jti
 *   3. POST grant_type=client_credentials with the jwt-bearer assertion type
 *   4. cache the access token per connection until 60 s before it expires
 *
 * The private key is read from `process.env[privateKeyEnvName]`, and the NAME
 * must match EHR_PRIVATE_KEY_ENV_NAME so a connection row can never point at
 * another server secret (JWT_SECRET, a Twilio token...). The base64 PEM is
 * decoded in memory only; nothing about the key, the assertion or the token is
 * logged or put in an error message.
 */
import { createHash, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';

import {
  FhirAuthError,
  type FetchLike,
  type FhirAccessTokenProvider,
  type FhirAuditFn,
} from './types';

export const EHR_PRIVATE_KEY_ENV_NAME = /^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$/;

const ASSERTION_LIFETIME_SECONDS = 240;
const REFRESH_MARGIN_MS = 60_000;
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

export function assertPrivateKeyEnvName(name: string): void {
  if (!EHR_PRIVATE_KEY_ENV_NAME.test(name)) {
    throw new FhirAuthError('config', 'private key env name must match ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$');
  }
}

/** Read and decode the base64 PEM named by `envName`. Errors name the variable, never its value. */
export function loadPrivateKeyPem(envName: string, env: NodeJS.ProcessEnv = process.env): string {
  assertPrivateKeyEnvName(envName);
  const raw = env[envName]?.trim();
  if (!raw) throw new FhirAuthError('config', `${envName} is not set`);
  const pem = Buffer.from(raw, 'base64').toString('utf8');
  if (!/-----BEGIN (RSA |EC )?PRIVATE KEY-----/.test(pem)) {
    throw new FhirAuthError('config', `${envName} does not decode to a PEM private key`);
  }
  return pem;
}

/** GET {base}/.well-known/smart-configuration and return token_endpoint. */
export async function discoverTokenEndpoint(
  baseUrl: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {}
): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${baseUrl.replace(/\/+$/, '')}/.well-known/smart-configuration`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
  } catch {
    throw new FhirAuthError('discovery', 'SMART configuration request failed');
  }
  if (!res.ok) throw new FhirAuthError('discovery', `SMART configuration returned HTTP ${res.status}`, res.status);
  const json = (await res.json().catch(() => ({}))) as { token_endpoint?: unknown };
  if (typeof json.token_endpoint !== 'string' || !json.token_endpoint) {
    throw new FhirAuthError('discovery', 'SMART configuration has no token_endpoint');
  }
  return json.token_endpoint;
}

export interface ClientAssertionInput {
  clientId: string;
  tokenUrl: string;
  privateKeyPem: string;
  now: Date;
  /** Optional `kid` header when the server holds several keys (JWKS). */
  keyId?: string;
}

export function buildClientAssertion(input: ClientAssertionInput): string {
  const iat = Math.floor(input.now.getTime() / 1000);
  return jwt.sign(
    {
      iss: input.clientId,
      sub: input.clientId,
      aud: input.tokenUrl,
      jti: randomUUID(),
      iat,
      exp: iat + ASSERTION_LIFETIME_SECONDS,
    },
    input.privateKeyPem,
    {
      algorithm: 'RS384',
      header: { alg: 'RS384', typ: 'JWT', ...(input.keyId ? { kid: input.keyId } : {}) },
    }
  );
}

export interface SmartBackendAuthOptions {
  /** Cache key; one token per connection. Use the ehr_connections id. */
  connectionKey: string;
  baseUrl: string;
  clientId: string;
  privateKeyEnvName: string;
  /** Skip discovery when the connection row already stores it. */
  tokenUrl?: string | null;
  scopes?: string | null;
  keyId?: string;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  audit?: FhirAuditFn;
  timeoutMs?: number;
}

type CachedToken = { accessToken: string; refreshAt: number };
const tokenCache = new Map<string, CachedToken>();

/** Test hook and admin "reconnect": forget every cached token. */
export function clearFhirTokenCache(): void {
  tokenCache.clear();
}

export function createSmartBackendAuth(opts: SmartBackendAuthOptions): FhirAccessTokenProvider {
  // Validate the env NAME eagerly so a bad connection row fails at construction.
  assertPrivateKeyEnvName(opts.privateKeyEnvName);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date());
  let tokenUrl = opts.tokenUrl?.trim() || null;

  const emit: FhirAuditFn = (event) => {
    try {
      opts.audit?.(event);
    } catch {
      // An audit sink must never break auth.
    }
  };

  async function requestToken(): Promise<CachedToken> {
    if (!tokenUrl) tokenUrl = await discoverTokenEndpoint(opts.baseUrl, { fetchImpl, timeoutMs: opts.timeoutMs });
    const privateKeyPem = loadPrivateKeyPem(opts.privateKeyEnvName, opts.env ?? process.env);
    const issuedAt = now();
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: buildClientAssertion({
        clientId: opts.clientId,
        tokenUrl,
        privateKeyPem,
        now: issuedAt,
        keyId: opts.keyId,
      }),
    });
    if (opts.scopes?.trim()) form.set('scope', opts.scopes.trim());
    const body = form.toString();
    const requestSha256 = createHash('sha256').update(`POST ${tokenUrl}\n${body}`).digest('hex');

    const started = Date.now();
    let res: Response;
    try {
      res = await fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      emit({ operation: 'token', httpStatus: null, latencyMs: Date.now() - started, ok: false, errorCode: timedOut ? 'timeout' : 'network', requestSha256 });
      throw new FhirAuthError('token', timedOut ? 'token request timed out' : 'token request failed');
    }
    emit({ operation: 'token', httpStatus: res.status, latencyMs: Date.now() - started, ok: res.ok, errorCode: res.ok ? null : `http_${res.status}`, requestSha256 });

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const oauthError = typeof json.error === 'string' ? json.error : undefined;
      throw new FhirAuthError('token', `token endpoint returned HTTP ${res.status}${oauthError ? ` (${oauthError})` : ''}`, res.status, oauthError);
    }
    if (typeof json.access_token !== 'string' || !json.access_token) {
      throw new FhirAuthError('token', 'token response has no access_token');
    }
    const expiresInSeconds = Number(json.expires_in ?? 300);
    const lifetimeMs = (Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 300) * 1000;
    return {
      accessToken: json.access_token,
      refreshAt: issuedAt.getTime() + Math.max(0, lifetimeMs - REFRESH_MARGIN_MS),
    };
  }

  return {
    async getAccessToken() {
      const cached = tokenCache.get(opts.connectionKey);
      if (cached && now().getTime() < cached.refreshAt) return cached.accessToken;
      const fresh = await requestToken();
      tokenCache.set(opts.connectionKey, fresh);
      return fresh.accessToken;
    },
    invalidate() {
      tokenCache.delete(opts.connectionKey);
    },
  };
}
