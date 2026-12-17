/**
 * Stedi eligibility response (2026-06-01 `plans` shape) → what care loops use
 * (close the loop, C4.1). Pure. Unknown or missing data stays `undefined`,
 * never `false`: "the payer did not say" is not "not covered".
 *
 * Read from Stedi's docs on 2026-09-26 (eligibility-response-shapes,
 * eligibility-active-coverage-benefits, eligibility-plan-details,
 * eligibility-stc-procedure-codes):
 * - Coverage status lives in plans[].benefits.statuses[].status. "Values
 *   beginning with ACTIVE indicate active coverage, and values beginning with
 *   INACTIVE indicate inactive coverage" — so match the prefix (seen:
 *   ACTIVE_COVERAGE, INACTIVE).
 * - Cost share: coPayment[] (amount, a string), coInsurance[] (percent),
 *   deductible[]; network.indicator IN_NETWORK | OUT_OF_NETWORK |
 *   IN_AND_OUT_OF_NETWORK (applies to the BENEFIT, not whether the provider is
 *   in network). Explicit non-coverage: nonCovered[].
 * - Service type codes (X12 005010, from Stedi's "Full STC list"): 98
 *   Professional (Physician) Visit - Office; 88 Pharmacy; 56 Medically Related
 *   Transportation; 42 Home Health Care; 12 Durable Medical Equipment
 *   Purchase; 18 Durable Medical Equipment Rental; DM Durable Medical
 *   Equipment; 30 Health Benefit Plan Coverage.
 * - Medicare Advantage: from a non-CMS payer, a benefit with insuranceType
 *   MEDICARE_PART_A / MEDICARE_PART_B or an MBI in subscriber.additionalInformation;
 *   from CMS, a contactFollowingEntityForInformation entry for STC 30 whose
 *   messages carry "MA Bill Option Code - A|B|C" (locked in to an MA plan).
 * There is no STC for "specialist"; a specialist copay is read only from an
 * office-visit copay whose messages say "specialist".
 */

export interface BenefitSummary {
  planLabel?: string;
  isMedicareAdvantage?: boolean;
  officeVisitCopay?: number;
  specialistCopay?: number;
  pharmacyBenefit?: boolean;
  transportBenefit?: boolean;
  dmeBenefit?: boolean;
  homeHealthBenefit?: boolean;
}

export type NormalizedEligibilityStatus = 'active' | 'inactive' | 'unavailable' | 'unknown';

export interface NormalizedEligibility {
  status: NormalizedEligibilityStatus;
  benefits: BenefitSummary;
  insuranceTypes: string[];
  benefitCategories: string[];
  /** Stedi / payer error codes only, never descriptions. */
  errorCodes: string[];
}

type Entry = {
  status?: string;
  amount?: string;
  percent?: string;
  insuranceType?: string;
  planCoverageDescription?: string;
  network?: { indicator?: string };
  service?: { value?: string; definition?: string; system?: string };
  messages?: string[];
};

type Plan = { name?: string; benefits?: Record<string, Entry[] | undefined> };

type Response = {
  payerId?: string;
  plans?: Plan[];
  errors?: Array<{ code?: unknown }>;
  subscriber?: { additionalInformation?: { mbi?: string } };
  dependent?: { additionalInformation?: { mbi?: string } };
};

const COVERAGE_ARRAYS = ['statuses', 'coPayment', 'coInsurance', 'deductible', 'limitations', 'benefitDescription', 'outOfPocket'];

export function normalizeStediEligibility(json: unknown): NormalizedEligibility {
  const body = (json ?? {}) as Response;
  const plans = Array.isArray(body.plans) ? body.plans : [];
  const errorCodes = (body.errors ?? []).map((e) => (typeof e.code === 'string' ? e.code : String(e.code ?? ''))).filter(Boolean);
  const all = (key: string): Entry[] => plans.flatMap((p) => (Array.isArray(p.benefits?.[key]) ? (p.benefits![key] as Entry[]) : []));

  const statuses = all('statuses');
  const benefitCategories = [...new Set(plans.flatMap((p) => Object.entries(p.benefits ?? {}).filter(([, v]) => Array.isArray(v) && v.length).map(([k]) => k)))].sort();
  const insuranceTypes = [...new Set(COVERAGE_ARRAYS.flatMap(all).map((e) => e.insuranceType).filter((t): t is string => Boolean(t)))].sort();

  let status: NormalizedEligibilityStatus = 'unknown';
  const coverageStatuses = statuses.filter((s) => !s.service?.value || s.service.value === '30');
  const statusPool = coverageStatuses.length ? coverageStatuses : statuses;
  if (statusPool.some((s) => (s.status ?? '').startsWith('ACTIVE'))) status = 'active';
  else if (statusPool.some((s) => (s.status ?? '').startsWith('INACTIVE'))) status = 'inactive';
  else if (errorCodes.length) status = 'unavailable';

  const hasService = (codes: string[]) => (e: Entry) => Boolean(e.service?.value && codes.includes(e.service.value));
  const benefitFor = (codes: string[]): boolean | undefined => {
    const covered = COVERAGE_ARRAYS.flatMap(all).filter(hasService(codes));
    if (covered.some((e) => !e.status || e.status.startsWith('ACTIVE'))) return true;
    if (all('nonCovered').some(hasService(codes)) || covered.some((e) => (e.status ?? '').startsWith('INACTIVE'))) return false;
    return undefined;
  };

  const copays = all('coPayment').filter(hasService(['98'])).filter((e) => e.amount !== undefined && Number.isFinite(Number(e.amount)));
  const inNetwork = (e: Entry) => e.network?.indicator === 'IN_NETWORK' || e.network?.indicator === 'IN_AND_OUT_OF_NETWORK';
  const specialist = copays.find((e) => inNetwork(e) && (e.messages ?? []).some((m) => /specialist/i.test(m)));
  const office = copays.find((e) => inNetwork(e) && !(e.messages ?? []).some((m) => /specialist/i.test(m))) ?? copays.find(inNetwork);

  const isCms = (body.payerId ?? '').toUpperCase() === 'CMS';
  let isMedicareAdvantage: boolean | undefined;
  if (isCms) {
    const maBill = all('contactFollowingEntityForInformation')
      .filter(hasService(['30']))
      .some((e) => (e.messages ?? []).some((m) => /MA Bill Option Code\s*-\s*[ABC]\b/i.test(m)));
    isMedicareAdvantage = maBill ? true : status === 'active' ? false : undefined;
  } else if (
    insuranceTypes.some((t) => t === 'MEDICARE_PART_A' || t === 'MEDICARE_PART_B') ||
    Boolean(body.subscriber?.additionalInformation?.mbi || body.dependent?.additionalInformation?.mbi)
  ) {
    isMedicareAdvantage = true;
  }

  const planLabel = plans.find((p) => p.name)?.name ?? statuses.find((s) => s.planCoverageDescription)?.planCoverageDescription;

  const benefits: BenefitSummary = {};
  if (planLabel) benefits.planLabel = planLabel;
  if (isMedicareAdvantage !== undefined) benefits.isMedicareAdvantage = isMedicareAdvantage;
  if (office) benefits.officeVisitCopay = Number(office.amount);
  if (specialist) benefits.specialistCopay = Number(specialist.amount);
  const pharmacy = benefitFor(['88']);
  const transport = benefitFor(['56']);
  const dme = benefitFor(['12', '18', 'DM']);
  const homeHealth = benefitFor(['42']);
  if (pharmacy !== undefined) benefits.pharmacyBenefit = pharmacy;
  if (transport !== undefined) benefits.transportBenefit = transport;
  if (dme !== undefined) benefits.dmeBenefit = dme;
  if (homeHealth !== undefined) benefits.homeHealthBenefit = homeHealth;

  return { status, benefits, insuranceTypes, benefitCategories, errorCodes };
}
