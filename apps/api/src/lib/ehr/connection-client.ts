/**
 * EHR connection → FHIR client (close the loop, C3.1; FEATURE_EHR_FHIR).
 *
 * Loads an `ehr_connections` row, builds the vendor-neutral client from
 * packages/common/src/fhir with the row's vendor profile and auth, and wires
 * the client's audit callback to `integration_calls` (vendor 'fhir', the
 * connection id, and the optional patient / care-loop ids). Every HTTP request
 * — every page, retry and token call — becomes one values-free audit row.
 *
 * Refusals (all before any network call): a row that names a private key env
 * var not matching ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$, or one that is not set in
 * the environment (the error names the variable, never its value). A token
 * failure marks the connection `error` with a short message (never a body).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import {
  EHR_PRIVATE_KEY_ENV_NAME,
  FhirAuthError,
  FhirClientError,
  createFhirClient,
  createSmartBackendAuth,
  getFhirVendorProfile,
  type FetchLike,
  type FhirAccessTokenProvider,
  type FhirAuditEvent,
  type FhirClient,
} from '../../../../../packages/common/src/fhir';
import type { EhrConnection } from '../../../../../packages/storage/src/schema';
import type { IntegrationCallAudit } from '../../../../../packages/storage/src/repositories/integration-call-repository';

const logger = createLogger('ehr-connection-client');

export class EhrConnectionError extends Error {
  constructor(
    public readonly code: 'not_found' | 'paused' | 'config',
    message: string
  ) {
    super(message);
    this.name = 'EhrConnectionError';
  }
}

export interface ConnectionClientDeps {
  getConnection?: (id: string) => Promise<EhrConnection | undefined>;
  insertAudit?: (audit: IntegrationCallAudit) => Promise<void>;
  markError?: (id: string, message: string) => Promise<void>;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  /** Allow a paused connection (admin "Test connection" only). */
  allowPaused?: boolean;
}

async function defaultGetConnection(id: string): Promise<EhrConnection | undefined> {
  const { ehrConnectionRepository } = await import('../../../../../packages/storage/src/repositories/ehr-connection-repository');
  return ehrConnectionRepository.getById(id);
}

async function defaultInsertAudit(audit: IntegrationCallAudit): Promise<void> {
  const { integrationCallRepository } = await import('../../../../../packages/storage/src/repositories/integration-call-repository');
  await integrationCallRepository.insert(audit);
}

async function defaultMarkError(id: string, message: string): Promise<void> {
  const { ehrConnectionRepository } = await import('../../../../../packages/storage/src/repositories/ehr-connection-repository');
  await ehrConnectionRepository.markError(id, message);
}

/** Pure: why a connection row cannot be used, or null. Never includes an env value. */
export function connectionConfigProblem(row: Pick<EhrConnection, 'authMode' | 'privateKeyEnvName' | 'clientId'>, env: NodeJS.ProcessEnv): string | null {
  if (row.authMode !== 'smart_backend') return null;
  if (!row.clientId) return 'connection has smart_backend auth but no client id';
  if (!row.privateKeyEnvName || !EHR_PRIVATE_KEY_ENV_NAME.test(row.privateKeyEnvName)) {
    return 'private key env name must match ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$';
  }
  if (!env[row.privateKeyEnvName]?.trim()) return `${row.privateKeyEnvName} is not set`;
  return null;
}

export interface ConnectionClient {
  client: FhirClient;
  connection: EhrConnection;
  auth: FhirAccessTokenProvider | null;
}

export async function getFhirClientForConnection(
  connectionId: string,
  scope: { patientId?: string | null; careLoopId?: string | null } = {},
  deps: ConnectionClientDeps = {}
): Promise<ConnectionClient> {
  const env = deps.env ?? process.env;
  const connection = await (deps.getConnection ?? defaultGetConnection)(connectionId);
  if (!connection) throw new EhrConnectionError('not_found', 'EHR connection not found');
  if (connection.status === 'paused' && !deps.allowPaused) throw new EhrConnectionError('paused', 'EHR connection is paused');
  const problem = connectionConfigProblem(connection, env);
  if (problem) throw new EhrConnectionError('config', problem);

  const insertAudit = deps.insertAudit ?? defaultInsertAudit;
  const markError = deps.markError ?? defaultMarkError;
  const audit = (event: FhirAuditEvent) => {
    void insertAudit({
      vendor: 'fhir',
      connectionId: connection.id,
      patientId: scope.patientId ?? null,
      careLoopId: scope.careLoopId ?? null,
      ...event,
    }).catch((error) => logger.warn('Failed to write an integration_calls row', { error: error instanceof Error ? error.message : String(error) }));
  };

  const profile = getFhirVendorProfile(connection.vendor);
  let auth: FhirAccessTokenProvider | null = null;
  if (connection.authMode === 'smart_backend') {
    const inner = createSmartBackendAuth({
      connectionKey: connection.id,
      baseUrl: connection.fhirBaseUrl,
      clientId: connection.clientId!,
      privateKeyEnvName: connection.privateKeyEnvName!,
      tokenUrl: connection.tokenUrl,
      scopes: connection.scopes ?? profile.defaultScopes,
      fetchImpl: deps.fetchImpl,
      env,
      audit,
    });
    auth = {
      async getAccessToken() {
        try {
          return await inner.getAccessToken();
        } catch (error) {
          if (error instanceof FhirAuthError) {
            void markError(connection.id, `auth ${error.code}${error.status ? ` HTTP ${error.status}` : ''}${error.oauthError ? ` (${error.oauthError})` : ''}`).catch(() => undefined);
          }
          throw error;
        }
      },
      invalidate: () => inner.invalidate(),
    };
  }

  const client = createFhirClient({
    baseUrl: connection.fhirBaseUrl,
    profile,
    auth,
    audit,
    fetchImpl: deps.fetchImpl,
    writeAllowedHosts: env.EHR_WRITE_ALLOWED_HOSTS ?? null,
  });
  return { client, connection, auth };
}

export interface ConnectionTestResult {
  ok: boolean;
  fhirVersion: string | null;
  tokenOk: boolean | null;
  latencyMs: number;
  error: string | null;
}

/** Admin "Test connection": CapabilityStatement + token. Never returns a secret or a body. */
export async function testEhrConnection(connectionId: string, deps: ConnectionClientDeps = {}): Promise<ConnectionTestResult> {
  const started = Date.now();
  try {
    const { client, auth } = await getFhirClientForConnection(connectionId, {}, { ...deps, allowPaused: true });
    const cap = await client.metadata();
    let tokenOk: boolean | null = null;
    if (auth) {
      await auth.getAccessToken();
      tokenOk = true;
    }
    return { ok: true, fhirVersion: cap.fhirVersion ?? null, tokenOk, latencyMs: Date.now() - started, error: null };
  } catch (error) {
    const message =
      error instanceof EhrConnectionError
        ? error.message
        : error instanceof FhirAuthError
          ? `auth ${error.code}${error.status ? ` HTTP ${error.status}` : ''}${error.oauthError ? ` (${error.oauthError})` : ''}`
          : error instanceof FhirClientError
            ? `${error.code}${error.status ? ` HTTP ${error.status}` : ''}`
            : 'unexpected error';
    return { ok: false, fhirVersion: null, tokenOk: error instanceof FhirAuthError ? false : null, latencyMs: Date.now() - started, error: message };
  }
}
