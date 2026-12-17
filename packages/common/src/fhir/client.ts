/**
 * Vendor-neutral FHIR R4 client (close the loop, C1.2). Built on fetch in the
 * style of apps/api/src/lib/connectors/google-client.ts: no FHIR SDK, every
 * dependency injectable so tests never touch the network.
 *
 * - read / search / metadata / getAttachment / create
 * - search follows Bundle.link[relation=next] up to the profile's page cap,
 *   and only on the connection's own origin (a bearer token never follows a
 *   link to another host)
 * - 15 s timeout per request; up to 3 retries with jittered backoff on
 *   429/502/503/504 (Retry-After honoured, capped), plus network errors and
 *   timeouts for reads; writes retry only on 429/503 (not processed)
 * - one 401 with auth: drop the cached token and retry once
 * - `audit` gets one event per HTTP request, never a body (see types.ts)
 * - create() refuses unless the base URL host is on the write allow-list
 *   (EHR_WRITE_ALLOWED_HOSTS, default localhost). Vendor never grants writes.
 */
import { createHash } from 'crypto';

import { getFhirVendorProfile, type FhirVendorProfile, type FhirVendorProfileId } from './profiles';
import {
  FhirClientError,
  type Attachment,
  type Bundle,
  type CapabilityStatement,
  type FetchLike,
  type FhirAccessTokenProvider,
  type FhirAuditEvent,
  type FhirAuditFn,
  type FhirResource,
} from './types';

const DEFAULT_WRITE_HOSTS = 'localhost,127.0.0.1';
const RETRIABLE_READ = new Set([429, 502, 503, 504]);
const RETRIABLE_WRITE = new Set([429, 503]);
const MAX_RETRY_AFTER_MS = 10_000;

/** Is this base URL's host on the write allow-list? Unparseable → no. */
export function isFhirWriteAllowed(baseUrl: string, allowedHostsCsv: string | null | undefined): boolean {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const allowed = (allowedHostsCsv && allowedHostsCsv.trim() ? allowedHostsCsv : DEFAULT_WRITE_HOSTS)
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(hostname);
}

export type SearchParams = Record<string, string | number | boolean | Array<string | number> | undefined>;

export interface FhirSearchResult<T extends FhirResource> {
  /** Entries whose resourceType is the searched type. */
  resources: T[];
  /** Everything else returned (`_include`, OperationOutcome warnings...). */
  included: FhirResource[];
  pages: number;
  /** A `next` link remained when the page cap was hit. */
  truncated: boolean;
}

export interface FhirClientOptions {
  baseUrl: string;
  auth?: FhirAccessTokenProvider | null;
  profile?: FhirVendorProfileId | FhirVendorProfile;
  audit?: FhirAuditFn;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
  /** Defaults to process.env.EHR_WRITE_ALLOWED_HOSTS. */
  writeAllowedHosts?: string | null;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface FhirClient {
  readonly baseUrl: string;
  readonly profile: FhirVendorProfile;
  metadata(): Promise<CapabilityStatement>;
  read<T extends FhirResource>(type: T['resourceType'], id: string): Promise<T>;
  search<T extends FhirResource>(
    type: T['resourceType'],
    params?: SearchParams,
    opts?: { maxPages?: number }
  ): Promise<FhirSearchResult<T>>;
  /** Inline `data`, else GET `url` (same origin only). Returns the raw bytes. */
  getAttachment(attachment: Attachment): Promise<Buffer>;
  create<T extends FhirResource>(type: T['resourceType'], resource: T): Promise<T>;
}

type RawResponse = { status: number; body: unknown; bytes: Buffer | null };

export function createFhirClient(opts: FhirClientOptions): FhirClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    throw new FhirClientError('config', 'FHIR base URL is not a valid URL');
  }
  const profile = typeof opts.profile === 'object' ? opts.profile : getFhirVendorProfile(opts.profile);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxRetries = opts.maxRetries ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;

  const emit = (event: FhirAuditEvent) => {
    try {
      opts.audit?.(event);
    } catch {
      // An audit sink must never break a read.
    }
  };

  function backoffMs(attempt: number, retryAfter: string | null): number {
    const seconds = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    const base = 500 * 2 ** attempt;
    return Math.round(base / 2 + random() * (base / 2));
  }

  async function send(
    method: 'GET' | 'POST',
    url: string,
    operation: string,
    init: { body?: string; accept?: string; raw?: boolean } = {}
  ): Promise<RawResponse> {
    if (new URL(url).origin !== origin) {
      throw new FhirClientError('refused', `refusing to send ${operation} to a different origin than the connection`);
    }
    const requestSha256 = createHash('sha256').update(`${method} ${url}\n${init.body ?? ''}`).digest('hex');
    const retriable = method === 'GET' ? RETRIABLE_READ : RETRIABLE_WRITE;
    let reauthed = false;

    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Accept: init.accept ?? 'application/fhir+json' };
      if (init.body !== undefined) headers['Content-Type'] = 'application/fhir+json';
      if (opts.auth) headers.Authorization = `Bearer ${await opts.auth.getAccessToken()}`;

      const started = Date.now();
      let res: Response;
      try {
        res = await fetchImpl(url, { method, headers, body: init.body, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        const errorCode = timedOut ? 'timeout' : 'network';
        emit({ operation, httpStatus: null, latencyMs: Date.now() - started, ok: false, errorCode, requestSha256 });
        if (method === 'GET' && attempt < maxRetries) {
          await sleep(backoffMs(attempt, null));
          continue;
        }
        throw new FhirClientError(errorCode, `${operation} ${timedOut ? 'timed out' : 'failed (network)'}`);
      }
      emit({
        operation,
        httpStatus: res.status,
        latencyMs: Date.now() - started,
        ok: res.ok,
        errorCode: res.ok ? null : `http_${res.status}`,
        requestSha256,
      });

      if (res.status === 401 && opts.auth && !reauthed) {
        reauthed = true;
        opts.auth.invalidate();
        continue;
      }
      if (retriable.has(res.status) && attempt < maxRetries) {
        await sleep(backoffMs(attempt, res.headers.get('retry-after')));
        continue;
      }
      if (init.raw && res.ok) {
        return { status: res.status, body: null, bytes: Buffer.from(await res.arrayBuffer()) };
      }
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const issueCode = (body as { issue?: Array<{ code?: unknown }> } | null)?.issue?.[0]?.code;
        throw new FhirClientError(
          'http',
          `${operation} returned HTTP ${res.status}`,
          res.status,
          typeof issueCode === 'string' ? issueCode : undefined
        );
      }
      return { status: res.status, body, bytes: null };
    }
  }

  function searchUrl(type: string, params: SearchParams): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) query.append(key, value.join(','));
      else query.append(key, String(value));
    }
    if (!query.has('_count')) query.set('_count', String(profile.pageSize));
    return `${baseUrl}/${type}?${query.toString()}`;
  }

  function nextLink(bundle: Bundle): string | null {
    const next = bundle.link?.find((l) => l.relation === 'next')?.url;
    if (!next) return null;
    return new URL(next, `${baseUrl}/`).toString();
  }

  return {
    baseUrl,
    profile,

    async metadata() {
      const { body } = await send('GET', `${baseUrl}/metadata`, 'metadata');
      const cap = body as CapabilityStatement | null;
      if (cap?.resourceType !== 'CapabilityStatement') throw new FhirClientError('shape', 'metadata is not a CapabilityStatement');
      return cap;
    },

    async read<T extends FhirResource>(type: T['resourceType'], id: string) {
      const { body } = await send('GET', `${baseUrl}/${type}/${encodeURIComponent(id)}`, `read ${type}`);
      const resource = body as T | null;
      if (resource?.resourceType !== type) throw new FhirClientError('shape', `read ${type} returned a different resource type`);
      return resource;
    },

    async search<T extends FhirResource>(type: T['resourceType'], params: SearchParams = {}, searchOpts: { maxPages?: number } = {}) {
      const maxPages = Math.max(1, searchOpts.maxPages ?? profile.maxPages);
      const resources: T[] = [];
      const included: FhirResource[] = [];
      let url: string | null = searchUrl(type, params);
      let pages = 0;
      while (url && pages < maxPages) {
        const { body } = await send('GET', url, `search ${type}`);
        const bundle = body as Bundle | null;
        if (bundle?.resourceType !== 'Bundle') throw new FhirClientError('shape', `search ${type} did not return a Bundle`);
        pages += 1;
        for (const entry of bundle.entry ?? []) {
          const resource = entry.resource as FhirResource | undefined;
          if (!resource) continue;
          if (resource.resourceType === type) resources.push(resource as T);
          else included.push(resource);
        }
        url = nextLink(bundle);
      }
      return { resources, included, pages, truncated: url !== null };
    },

    async getAttachment(attachment: Attachment) {
      if (attachment.data) return Buffer.from(attachment.data, 'base64');
      if (!attachment.url) throw new FhirClientError('shape', 'attachment has neither data nor url');
      const url = new URL(attachment.url, `${baseUrl}/`).toString();
      const { bytes } = await send('GET', url, 'read Binary', { accept: attachment.contentType || '*/*', raw: true });
      return bytes ?? Buffer.alloc(0);
    },

    async create<T extends FhirResource>(type: T['resourceType'], resource: T) {
      const allowList = opts.writeAllowedHosts !== undefined ? opts.writeAllowedHosts : process.env.EHR_WRITE_ALLOWED_HOSTS;
      if (!isFhirWriteAllowed(baseUrl, allowList)) {
        throw new FhirClientError('refused', `create ${type} refused: host is not in EHR_WRITE_ALLOWED_HOSTS`);
      }
      if (resource.resourceType !== type) throw new FhirClientError('shape', `create ${type} got a different resource type`);
      const { body } = await send('POST', `${baseUrl}/${type}`, `create ${type}`, { body: JSON.stringify(resource) });
      return (body as T | null) ?? resource;
    },
  };
}
