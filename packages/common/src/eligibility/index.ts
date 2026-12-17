/**
 * Eligibility provider seam for coverage routing.
 *
 * Eligibility data may eventually come from a 270/271 clearinghouse, but this
 * module deliberately knows nothing about storage or external vendors. Callers
 * inject the care-team observation reader so the default providers remain
 * small, testable, and safe to use before a PHI-approved adapter exists.
 */

import type { BenefitSummary } from './normalize-eligibility';
import type { FhirAuditFn } from '../fhir/types';
import { StediEligibilityProvider, type StediCoverageReader } from './stedi';

export type { BenefitSummary } from './normalize-eligibility';

export type EligibilityStatus = 'active' | 'inactive' | 'unavailable' | 'unknown';

export interface EligibilityResult {
  status: EligibilityStatus;
  checkedAt: Date;
  detail?: string;
  /** Close the loop (C4.1): normalized benefits, when a payer check returned them. Optional; existing callers ignore it. */
  benefits?: BenefitSummary;
  /** True when the answer came from a clearinghouse TEST mode (label it; never a real payer answer). */
  testMode?: boolean;
}

export interface EligibilityProvider {
  name: string;
  check(input: {
    patientId: string;
    payerClass?: string;
    planLabel?: string;
  }): Promise<EligibilityResult>;
}

/** Safe default while no external eligibility provider is configured. */
export class NoneEligibilityProvider implements EligibilityProvider {
  readonly name = 'none';

  async check(_input: {
    patientId: string;
    payerClass?: string;
    planLabel?: string;
  }): Promise<EligibilityResult> {
    return { status: 'unavailable', checkedAt: new Date() };
  }
}

export type CareTeamObservationReader = (
  patientId: string
) => Promise<{
  eligibilityStatus?: string | null;
  recordedAt: Date;
  detail?: string | null;
} | null>;

const ELIGIBILITY_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'inactive',
  'unavailable',
  'unknown',
]);

function normalizeEligibilityStatus(status: string | null | undefined): EligibilityStatus {
  return status && ELIGIBILITY_STATUSES.has(status) ? (status as EligibilityStatus) : 'unknown';
}

/** Uses the latest care-team-recorded observation as the manual source of truth. */
export class ManualEligibilityProvider implements EligibilityProvider {
  readonly name = 'manual';

  constructor(private readonly read: CareTeamObservationReader) {}

  async check(input: {
    patientId: string;
    payerClass?: string;
    planLabel?: string;
  }): Promise<EligibilityResult> {
    const observation = await this.read(input.patientId);
    if (!observation) {
      return { status: 'unknown', checkedAt: new Date() };
    }

    const result: EligibilityResult = {
      status: normalizeEligibilityStatus(observation.eligibilityStatus),
      checkedAt: observation.recordedAt,
    };
    if (observation.detail !== null && observation.detail !== undefined) {
      result.detail = observation.detail;
    }
    return result;
  }
}

/** Select the configured provider without making missing manual dependencies fatal. */
export function getEligibilityProvider(deps?: {
  readCareTeamObservation?: CareTeamObservationReader;
  /** Stedi only: demo-org gate and the patient's coverage (payer class / MA). */
  isDemoPatient?: (patientId: string) => Promise<boolean>;
  readCoverage?: StediCoverageReader;
  audit?: FhirAuditFn;
}): EligibilityProvider {
  const configured = process.env.ELIGIBILITY_PROVIDER?.trim().toLowerCase();
  if (configured === 'stedi' && process.env.STEDI_API_KEY?.trim()) {
    // Test mode + demo org enforced inside the provider (no network otherwise).
    return new StediEligibilityProvider({ isDemoPatient: deps?.isDemoPatient, readCoverage: deps?.readCoverage, audit: deps?.audit });
  }
  if (configured !== 'manual') {
    return new NoneEligibilityProvider();
  }
  if (!deps?.readCareTeamObservation) {
    console.warn(
      'ELIGIBILITY_PROVIDER=manual requires readCareTeamObservation; falling back to the none provider.'
    );
    return new NoneEligibilityProvider();
  }
  return new ManualEligibilityProvider(deps.readCareTeamObservation);
}
