/**
 * Shared types for the vendor-neutral FHIR R4 client (close the loop, C1.2).
 *
 * Resource shapes come from `@types/fhir` (types only; `fhir/r4`). Nothing here
 * carries a payload: the audit event is deliberately the ONLY thing the client
 * reports about a request, and it holds a hash, never a body.
 */
import type { Attachment, Bundle, CapabilityStatement, FhirResource } from 'fhir/r4';

export type { Attachment, Bundle, CapabilityStatement, FhirResource };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One event per HTTP request (every retry and every page is its own event).
 * This is the full shape — a test pins that nothing else ever appears on it.
 * Rows in `integration_calls` (C2.1) are written from these.
 */
export interface FhirAuditEvent {
  /** e.g. `search Encounter`, `read Patient`, `create DocumentReference`, `metadata`, `token`. */
  operation: string;
  /** null when no response arrived (timeout, network error). */
  httpStatus: number | null;
  latencyMs: number;
  ok: boolean;
  /** `timeout` | `network` | `http_<status>` | null. */
  errorCode: string | null;
  /** sha256 of method + URL + body. Lets two calls be matched without storing either. */
  requestSha256: string;
}

export type FhirAuditFn = (event: FhirAuditEvent) => void;

export type FhirClientErrorCode = 'http' | 'timeout' | 'network' | 'refused' | 'config' | 'shape';

export class FhirClientError extends Error {
  constructor(
    public readonly code: FhirClientErrorCode,
    message: string,
    public readonly status?: number,
    /** OperationOutcome.issue[0].code only — never diagnostics, which can echo chart text. */
    public readonly issueCode?: string
  ) {
    super(message);
    this.name = 'FhirClientError';
  }
}

export type FhirAuthErrorCode = 'config' | 'discovery' | 'token';

export class FhirAuthError extends Error {
  constructor(
    public readonly code: FhirAuthErrorCode,
    message: string,
    public readonly status?: number,
    /** The OAuth `error` value (e.g. `invalid_client`), never the description or assertion. */
    public readonly oauthError?: string
  ) {
    super(message);
    this.name = 'FhirAuthError';
  }
}

/** Anything that can put a bearer token on a request. `invalidate` drops a cached token after a 401. */
export interface FhirAccessTokenProvider {
  getAccessToken(): Promise<string>;
  invalidate(): void;
}
