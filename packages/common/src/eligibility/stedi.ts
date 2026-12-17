/**
 * Stedi eligibility (270/271) adapter — TEST MODE ONLY (close the loop C1.3,
 * completed in C4.1). Selected by getEligibilityProvider when
 * ELIGIBILITY_PROVIDER=stedi and STEDI_API_KEY is set.
 *
 * Endpoint choice (read 2026-09-26): POST
 * https://healthcare.us.stedi.com/2026-06-01/eligibility-check, the endpoint
 * Stedi recommends for new integrations (the legacy
 * 2024-04-01/change/medicalnetwork/eligibility/v3 is still live, with a flat
 * body and YYYYMMDD dates, and is NOT used). Header `Authorization: <key>`.
 *
 * Hard limits in code — each returns { status: 'unavailable' } with NO network
 * call:
 * - STEDI_TEST_MODE is not exactly "true"
 * - no STEDI_API_KEY
 * - the injected isDemoPatient(patientId) does not say yes (default: never)
 * - no test-mode mock maps to the patient's coverage
 * In test mode the patient's own subscriber is NEVER sent: the request is the
 * Stedi-published mock from config/demo/stedi-test-mocks.json (Medicare
 * Advantage → the Humana mock, Original Medicare → the CMS mock). Nothing here
 * logs; the only record of a call is the values-free audit event.
 */
import { createHash } from 'crypto';

import stediMocks from '../../../../config/demo/stedi-test-mocks.json';
import type { FetchLike, FhirAuditFn } from '../fhir/types';
import type { EligibilityProvider, EligibilityResult } from './index';
import { normalizeStediEligibility, type NormalizedEligibility } from './normalize-eligibility';

export const STEDI_ELIGIBILITY_URL = 'https://healthcare.us.stedi.com/2026-06-01/eligibility-check';

export interface StediMock {
  label: string;
  verified: boolean;
  payerId: string;
  subscriber: { memberId: string; firstName: string; lastName: string; dateOfBirth: string };
  serviceTypeCode: string;
}

export function getStediMock(key: string): StediMock | null {
  return (stediMocks.mocks as Record<string, StediMock>)[key] ?? null;
}

/** Pure: which published mock stands in for this coverage. */
export function mockKeyForCoverage(coverage: { payerClass?: string | null; isMedicareAdvantage?: boolean | null } | null): string | null {
  if (!coverage || coverage.payerClass !== 'medicare') return null;
  if (coverage.isMedicareAdvantage === true) return 'demo-a';
  if (coverage.isMedicareAdvantage === false) return 'demo-b';
  return null;
}

/** Pure: the request body for the 2026-06-01 endpoint. */
export function buildStediEligibilityRequest(mock: StediMock, provider: { organizationName: string; npi: string }): Record<string, unknown> {
  return {
    payerId: mock.payerId,
    provider: { name: { organization: provider.organizationName }, npi: provider.npi },
    subscriber: {
      memberId: mock.subscriber.memberId,
      dateOfBirth: mock.subscriber.dateOfBirth,
      name: { person: { firstName: mock.subscriber.firstName, lastName: mock.subscriber.lastName } },
    },
    encounter: { services: [{ value: mock.serviceTypeCode, system: 'STC' }] },
  };
}

export interface StediCoverageReader {
  (patientId: string): Promise<{ payerClass?: string | null; isMedicareAdvantage?: boolean | null } | null>;
}

export interface StediProviderOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  /** Values-free audit (integration_calls, vendor 'stedi'). */
  audit?: FhirAuditFn;
  /** Must say yes before anything is sent. Default: never. */
  isDemoPatient?: (patientId: string) => Promise<boolean>;
  /**
   * The patient's coverage, from patientCoverageRepository.readForEligibility.
   * Only payer class / Medicare Advantage are read here: in test mode the mock
   * subscriber is sent, never the decrypted member id.
   */
  readCoverage?: StediCoverageReader;
  /** Override the coverage → mock mapping (smoke script). */
  resolveMockKey?: (patientId: string) => Promise<string | null>;
  timeoutMs?: number;
}

export interface StediEligibilityResult extends EligibilityResult {
  normalized?: NormalizedEligibility;
  mockLabel?: string;
  mockVerified?: boolean;
}

function unavailable(detail: string): StediEligibilityResult {
  return { status: 'unavailable', checkedAt: new Date(), detail };
}

export class StediEligibilityProvider implements EligibilityProvider {
  readonly name = 'stedi';

  constructor(private readonly opts: StediProviderOptions = {}) {}

  async check(input: { patientId: string; payerClass?: string; planLabel?: string }): Promise<StediEligibilityResult> {
    const env = this.opts.env ?? process.env;
    if ((env.STEDI_TEST_MODE ?? '').trim() !== 'true') return unavailable('eligibility not enabled (Stedi test mode is off)');
    const apiKey = env.STEDI_API_KEY?.trim();
    if (!apiKey) return unavailable('eligibility not configured (STEDI_API_KEY is not set)');
    const isDemo = this.opts.isDemoPatient ? await this.opts.isDemoPatient(input.patientId).catch(() => false) : false;
    if (!isDemo) return unavailable('eligibility not enabled (demo org only)');

    let mockKey: string | null = null;
    if (this.opts.resolveMockKey) mockKey = await this.opts.resolveMockKey(input.patientId);
    else if (this.opts.readCoverage) mockKey = mockKeyForCoverage(await this.opts.readCoverage(input.patientId).catch(() => null));
    const mock = mockKey ? getStediMock(mockKey) : null;
    if (!mock) return unavailable('eligibility not enabled (no test-mode mock for this payer)');

    const provider = {
      organizationName: env.ELIGIBILITY_REQUESTING_ORG_NAME?.trim() || stediMocks.provider.organizationName,
      npi: env.ELIGIBILITY_REQUESTING_NPI?.trim() || stediMocks.provider.npi,
    };
    const body = JSON.stringify(buildStediEligibilityRequest(mock, provider));
    const requestSha256 = createHash('sha256').update(`POST ${STEDI_ELIGIBILITY_URL}\n${body}`).digest('hex');
    const started = Date.now();
    const emit = (httpStatus: number | null, ok: boolean, errorCode: string | null) => {
      try {
        this.opts.audit?.({ operation: 'stedi eligibility-check', httpStatus, latencyMs: Date.now() - started, ok, errorCode, requestSha256 });
      } catch {
        // An audit sink must never break the check.
      }
    };

    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(STEDI_ELIGIBILITY_URL, {
        method: 'POST',
        headers: { Authorization: apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      emit(null, false, timedOut ? 'timeout' : 'network');
      return { ...unavailable(`eligibility check failed (${timedOut ? 'timeout' : 'network'})`), testMode: true };
    }
    emit(res.status, res.ok, res.ok ? null : `http_${res.status}`);
    const normalized = normalizeStediEligibility(await res.json().catch(() => null));
    const status = res.ok ? normalized.status : 'unavailable';
    return {
      status,
      checkedAt: new Date(),
      ...(normalized.benefits.planLabel ? { detail: normalized.benefits.planLabel } : !res.ok ? { detail: `eligibility check failed (HTTP ${res.status})` } : {}),
      benefits: normalized.benefits,
      testMode: true,
      normalized,
      mockLabel: mock.label,
      mockVerified: mock.verified,
    };
  }
}
