/**
 * Da Vinci PAS (Prior Authorization Support) shape — constants and a minimal
 * reader for the payer's decision. C1.4 spike; the full PAS bundle builder and
 * ClaimResponse parser arrive in C4.2.
 *
 * Verified against the published IG 2.2.1 (STU 2.2.1 technical correction,
 * 2026-03-27, http://hl7.org/fhir/us/davinci-pas/2.2.1) on 2026-09-26, from the
 * JSON artifacts (OperationDefinition-Claim-submit / -Claim-inquiry, the request
 * and response Bundle profiles, extension-reviewAction, extension-reviewActionCode,
 * ValueSet-ClaimResponseOutcome, and the four example Bundles):
 * - POST [base]/Claim/$submit, in = PAS request Bundle (type `collection`,
 *   first entry a Claim), out = PAS response Bundle (first entry ClaimResponse).
 * - POST [base]/Claim/$inquire, out = Parameters with 0..* inquiry response Bundles.
 * - The decision is ClaimResponse.item.adjudication.extension(reviewAction)
 *   .extension(reviewActionCode).valueCodeableConcept, X12 306 codes in
 *   https://codesystem.x12.org/005010/306. Seen in the IG examples: A1
 *   "Certified in total", A3 "Not Certified", A4 "Pending", A6 "Modified" (spec
 *   text). A2 and C are standard X12 306 values NOT shown in the IG (the X12 value
 *   set is copyrighted) — treat as unverified.
 * - A pended response still has outcome `complete` (the outcome value set is
 *   complete | error | partial; `queued` is excluded); pending lives in A4. The
 *   pended example carries the pend number in item extension
 *   administrationReferenceNumber; the approved example carries the auth number
 *   in the reviewAction `number` sub-extension.
 * - IMPORTANT: the IG says clients SHALL use a Subscription (R4 backport,
 *   rest-hook) for the final answer to a pended request and SHOULD NOT poll
 *   $inquire while waiting. Our mock payer supports $inquire so the demo runs on
 *   simulated time; a real payer integration needs the subscription endpoint.
 */
import type { Bundle, ClaimResponse, CodeableConcept, Extension } from 'fhir/r4';

export const PAS_IG_VERSION = '2.2.1';
const SD = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition';

export const PAS_URLS = {
  requestBundleProfile: `${SD}/profile-pas-request-bundle`,
  responseBundleProfile: `${SD}/profile-pas-response-bundle`,
  claimProfile: `${SD}/profile-claim`,
  claimResponseProfile: `${SD}/profile-claimresponse`,
  reviewAction: `${SD}/extension-reviewAction`,
  reviewActionCode: `${SD}/extension-reviewActionCode`,
  administrationReferenceNumber: `${SD}/extension-administrationReferenceNumber`,
  authorizationNumber: `${SD}/extension-authorizationNumber`,
  x12ReviewActionCodeSystem: 'https://codesystem.x12.org/005010/306',
  adjudicationCategory: 'http://terminology.hl7.org/CodeSystem/adjudication',
} as const;

/** Tag every mock-payer response carries, so nothing downstream mistakes it for a real payer. */
export const MOCK_PAYER_TAG = { system: 'https://medcomm.ai/fhir/CodeSystem/demo-tags', code: 'mock-payer', display: 'Mock payer (Da Vinci PAS shape)' } as const;

export type PasDecision = 'approved' | 'partial' | 'denied' | 'pended' | 'modified' | 'cancelled' | 'unknown';

/** X12 306 → our decision. A2 and C are unverified against the IG (see header). */
export const X12_306_DECISIONS: Record<string, PasDecision> = {
  A1: 'approved',
  A2: 'partial',
  A3: 'denied',
  A4: 'pended',
  A6: 'modified',
  C: 'cancelled',
};

export interface PasReviewResult {
  decision: PasDecision;
  x12Code: string | null;
  /** Authorization number when approved (reviewAction `number`). */
  authorizationNumber: string | null;
  /** Payer's pend / administration reference (item extension). */
  administrationReferenceNumber: string | null;
  /** Denial reason text (reviewAction reasonCode text, else processNote). */
  reasonText: string | null;
  mockPayer: boolean;
}

function findExt(extensions: Extension[] | undefined, url: string): Extension | undefined {
  return extensions?.find((e) => e.url === url);
}

function codeOf(concept: CodeableConcept | undefined): string | null {
  return concept?.coding?.find((c) => c.system === PAS_URLS.x12ReviewActionCodeSystem)?.code ?? concept?.coding?.[0]?.code ?? null;
}

/** Pure: read the first item's review action from a PAS response Bundle (or a bare ClaimResponse). */
export function readPasReview(response: Bundle | ClaimResponse): PasReviewResult {
  const claimResponse: ClaimResponse | undefined =
    response.resourceType === 'ClaimResponse'
      ? response
      : (response.entry?.[0]?.resource as ClaimResponse | undefined);
  const mockPayer = [response.meta?.tag, claimResponse?.meta?.tag].some((tags) =>
    tags?.some((t) => t.system === MOCK_PAYER_TAG.system && t.code === MOCK_PAYER_TAG.code)
  );
  const empty: PasReviewResult = {
    decision: 'unknown',
    x12Code: null,
    authorizationNumber: null,
    administrationReferenceNumber: null,
    reasonText: null,
    mockPayer,
  };
  if (claimResponse?.resourceType !== 'ClaimResponse') return empty;

  const item = claimResponse.item?.[0];
  const reviewAction = item?.adjudication
    ?.map((a) => findExt(a.extension, PAS_URLS.reviewAction))
    .find(Boolean);
  const x12Code = codeOf(findExt(reviewAction?.extension, PAS_URLS.reviewActionCode)?.valueCodeableConcept);
  const reason = reviewAction?.extension?.find((e) => e.url === 'reasonCode')?.valueCodeableConcept;

  return {
    decision: x12Code ? X12_306_DECISIONS[x12Code] ?? 'unknown' : 'unknown',
    x12Code,
    authorizationNumber: findExt(reviewAction?.extension, 'number')?.valueString ?? claimResponse.preAuthRef ?? null,
    administrationReferenceNumber: findExt(item?.extension, PAS_URLS.administrationReferenceNumber)?.valueString ?? null,
    reasonText: reason?.text ?? reason?.coding?.[0]?.display ?? claimResponse.processNote?.[0]?.text ?? null,
    mockPayer,
  };
}
