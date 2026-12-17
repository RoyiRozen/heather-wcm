/**
 * PAS ClaimResponse → the decision a care loop acts on (close the loop, C4.2).
 * Pure. Built on readPasReview (pas.ts), which reads the X12 306 review action
 * from ClaimResponse.item.adjudication.extension(reviewAction), as the IG 2.2.1
 * examples do.
 *
 *   A1 → approved · A2 / A6 → partial (certified partial / modified) · A3 →
 *   denied · A4 → pended · anything else, an `error` outcome or an
 *   OperationOutcome → error
 *
 * trackingId is what the loop keeps to follow up: the payer's pend /
 * administration reference, else the authorization number, else the
 * ClaimResponse identifier.
 */
import type { Bundle, ClaimResponse, FhirResource, OperationOutcome } from 'fhir/r4';

import { readPasReview } from './pas';

export type PasLoopDecision = 'approved' | 'partial' | 'denied' | 'pended' | 'error';

export interface ParsedPasDecision {
  decision: PasLoopDecision;
  x12Code: string | null;
  trackingId: string | null;
  authorizationNumber: string | null;
  denialReasonCode: string | null;
  denialReasonText: string | null;
  mockPayer: boolean;
}

export function parsePasResponse(response: Bundle<FhirResource> | Bundle | ClaimResponse | OperationOutcome | null | undefined): ParsedPasDecision {
  const error: ParsedPasDecision = {
    decision: 'error',
    x12Code: null,
    trackingId: null,
    authorizationNumber: null,
    denialReasonCode: null,
    denialReasonText: null,
    mockPayer: false,
  };
  if (!response || response.resourceType === 'OperationOutcome') return error;
  const claimResponse = (response.resourceType === 'ClaimResponse' ? response : response.entry?.[0]?.resource) as ClaimResponse | undefined;
  if (claimResponse?.resourceType !== 'ClaimResponse') return error;

  const review = readPasReview(claimResponse);
  const bundleTagged = response.resourceType === 'Bundle' ? readPasReview(response as Bundle).mockPayer : false;
  const reasonCoding = claimResponse.item?.[0]?.adjudication
    ?.flatMap((a) => a.extension ?? [])
    .flatMap((e) => e.extension ?? [])
    .find((e) => e.url === 'reasonCode')?.valueCodeableConcept?.coding?.[0];

  let decision: PasLoopDecision = 'error';
  if (claimResponse.outcome !== 'error') {
    if (review.decision === 'approved') decision = 'approved';
    else if (review.decision === 'partial' || review.decision === 'modified') decision = 'partial';
    else if (review.decision === 'denied') decision = 'denied';
    else if (review.decision === 'pended') decision = 'pended';
  }

  return {
    decision,
    x12Code: review.x12Code,
    trackingId: review.administrationReferenceNumber ?? review.authorizationNumber ?? claimResponse.identifier?.[0]?.value ?? null,
    authorizationNumber: review.authorizationNumber,
    denialReasonCode: decision === 'denied' ? reasonCoding?.code ?? null : null,
    denialReasonText: decision === 'denied' ? review.reasonText : null,
    mockPayer: review.mockPayer || bundleTagged,
  };
}
