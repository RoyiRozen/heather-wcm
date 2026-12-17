/**
 * Da Vinci PAS client: Claim/$submit and Claim/$inquire (C1.4 skeleton; C4.2
 * adds the bundle builder and the full parser).
 *
 * Hard limit in code: the client refuses any base URL whose host is not in
 * PRIOR_AUTH_ALLOWED_HOSTS (default localhost,127.0.0.1), checked when the
 * client is created. Nothing in this project sends a PA to a real payer.
 *
 * `audit` gets one event per HTTP request with the same shape as the FHIR
 * client (operation, status, latency, ok, errorCode, sha256 of the request),
 * never a body. No retries: $submit is not idempotent, and a pended request is
 * followed up by the loop worker on its next check, not in a tight loop.
 */
import { createHash } from 'crypto';
import type { Bundle, Parameters } from 'fhir/r4';

import type { FetchLike, FhirAuditFn } from '../fhir/types';

const DEFAULT_ALLOWED_HOSTS = 'localhost,127.0.0.1';

export class PriorAuthClientError extends Error {
  constructor(
    public readonly code: 'refused' | 'config' | 'http' | 'timeout' | 'network' | 'shape',
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = 'PriorAuthClientError';
  }
}

export function isPriorAuthHostAllowed(baseUrl: string, allowedHostsCsv: string | null | undefined): boolean {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const allowed = (allowedHostsCsv && allowedHostsCsv.trim() ? allowedHostsCsv : DEFAULT_ALLOWED_HOSTS)
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(hostname);
}

export interface PasClientOptions {
  baseUrl: string;
  /** Defaults to process.env.PRIOR_AUTH_ALLOWED_HOSTS. */
  allowedHosts?: string | null;
  audit?: FhirAuditFn;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface PasClient {
  readonly baseUrl: string;
  /** Returns the PAS response Bundle (first entry ClaimResponse). */
  submit(requestBundle: Bundle): Promise<Bundle>;
  /** Returns the inquiry response Bundles (0..*). */
  inquire(inquiryBundle: Bundle): Promise<Bundle[]>;
}

export function createPasClient(opts: PasClientOptions): PasClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const allowList = opts.allowedHosts !== undefined ? opts.allowedHosts : process.env.PRIOR_AUTH_ALLOWED_HOSTS;
  if (!isPriorAuthHostAllowed(baseUrl, allowList)) {
    throw new PriorAuthClientError('refused', 'PAS base URL host is not in PRIOR_AUTH_ALLOWED_HOSTS');
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  async function post(operation: '$submit' | '$inquire', bundle: Bundle): Promise<unknown> {
    const url = `${baseUrl}/Claim/${operation}`;
    const body = JSON.stringify(bundle);
    const requestSha256 = createHash('sha256').update(`POST ${url}\n${body}`).digest('hex');
    const label = `pas ${operation}`;
    const started = Date.now();
    const emit = (httpStatus: number | null, ok: boolean, errorCode: string | null) => {
      try {
        opts.audit?.({ operation: label, httpStatus, latencyMs: Date.now() - started, ok, errorCode, requestSha256 });
      } catch {
        // An audit sink must never break the request.
      }
    };

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/fhir+json', Accept: 'application/fhir+json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      emit(null, false, timedOut ? 'timeout' : 'network');
      throw new PriorAuthClientError(timedOut ? 'timeout' : 'network', `${label} ${timedOut ? 'timed out' : 'failed (network)'}`);
    }
    emit(res.status, res.ok, res.ok ? null : `http_${res.status}`);
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new PriorAuthClientError('http', `${label} returned HTTP ${res.status}`, res.status);
    return json;
  }

  return {
    baseUrl,

    async submit(requestBundle) {
      const out = (await post('$submit', requestBundle)) as Bundle | null;
      if (out?.resourceType !== 'Bundle') throw new PriorAuthClientError('shape', '$submit did not return a Bundle');
      return out;
    },

    async inquire(inquiryBundle) {
      const out = (await post('$inquire', inquiryBundle)) as Bundle | Parameters | null;
      if (out?.resourceType === 'Bundle') return [out];
      if (out?.resourceType === 'Parameters') {
        return (out.parameter ?? [])
          .map((p) => p.resource)
          .filter((r): r is Bundle => r?.resourceType === 'Bundle');
      }
      throw new PriorAuthClientError('shape', '$inquire returned neither a Bundle nor Parameters');
    },
  };
}
