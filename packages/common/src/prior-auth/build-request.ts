/**
 * Build a Da Vinci PAS request Bundle from the chart (close the loop, C4.2).
 * Pure: the same facts, order, member id and `now` always give the same Bundle
 * (fullUrls are derived from a hash, not random), so a request can be
 * snapshot-tested and re-sent idempotently.
 *
 * Shape (PAS IG 2.2.1): Bundle.type `collection`, identifier + timestamp, the
 * Claim FIRST, then every resource the Claim references — Patient (with the
 * member id as an MB identifier), Coverage, insurer Organization, requestor
 * Organization, the ServiceRequest, and the discharge-summary
 * DocumentReference (as supportingInfo). Claim.use = preauthorization.
 *
 * Profile rules NOT yet met (the written-down gap to a real payer):
 * - Patient/Coverage/Organization/Practitioner are not tagged with the PAS
 *   profiles (profile-subscriber, profile-coverage, profile-insurer,
 *   profile-requestor, profile-practitionerrole) and do not carry every
 *   must-support element (addresses, NPI/TIN identifiers).
 * - No PractitionerRole for the ordering clinician (the facts carry no NPI).
 * - supportingInfo uses the core claiminformationcategory `attachment` code, not
 *   the PAS supporting-info slices; the DocumentReference has no attachment
 *   content (a real submission attaches the document).
 * - No item-level PAS extensions (itemTraceNumber, requestedService,
 *   certificationType, serviceItemRequestType).
 * - The Claim trace number is a deterministic local value, not an X12 TRN
 *   issued by the submitter's system.
 * The mock payer (scripts/lib/mock-pas.ts) accepts this; a real payer will not
 * until these are closed.
 */
import { createHash } from 'crypto';
import type { Bundle, Claim, Coverage, DocumentReference, FhirResource, Organization, Patient, ServiceRequest } from 'fhir/r4';

import type { DischargeFacts } from '../discharge-facts-types';
import { PAS_URLS } from './pas';

export interface BuildPasRequestInput {
  facts: DischargeFacts;
  /** The order (DischargeFacts.orders[].externalId) the PA is for. */
  orderExternalId: string;
  /** Decrypted in memory from patient_coverages at submit time; never stored in the facts. */
  memberId?: string | null;
  /** Requesting provider NPI, when known (ELIGIBILITY_REQUESTING_NPI in the demo). */
  requestorNpi?: string | null;
  expedited?: boolean;
  now: Date;
}

function uuidFrom(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Deterministic claim trace number for an (encounter, order) pair. */
export function pasTraceNumber(facts: DischargeFacts, orderExternalId: string): string {
  return createHash('sha256').update(`${facts.encounter.externalId}|${orderExternalId}`).digest('hex').slice(0, 16).toUpperCase();
}

export function buildPasRequestBundle(input: BuildPasRequestInput): Bundle<FhirResource> {
  const { facts } = input;
  const order = facts.orders.find((o) => o.externalId === input.orderExternalId);
  if (!order) throw new Error(`buildPasRequestBundle: order ${input.orderExternalId} is not in the facts`);
  if (!order.cptOrHcpcs) throw new Error('buildPasRequestBundle: the order has no CPT/HCPCS code');
  const seed = `${facts.encounter.externalId}|${order.externalId}`;
  const url = (kind: string) => `urn:uuid:${uuidFrom(`${seed}|${kind}`)}`;
  const refs = {
    claim: url('claim'),
    patient: url('patient'),
    coverage: url('coverage'),
    insurer: url('insurer'),
    requestor: url('requestor'),
    serviceRequest: url('service-request'),
    document: url('document'),
  };

  const patient: Patient = {
    resourceType: 'Patient',
    identifier: input.memberId
      ? [{ type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MB' }] }, value: input.memberId }]
      : undefined,
    name: [{ family: facts.patient.lastName ?? undefined, given: facts.patient.firstName ? [facts.patient.firstName] : undefined }],
    birthDate: facts.patient.birthDate ?? undefined,
  };
  const insurer: Organization = { resourceType: 'Organization', name: facts.coverage?.payerName ?? 'Unknown payer' };
  const requestor: Organization = {
    resourceType: 'Organization',
    name: facts.encounter.facilityLabel ?? 'Requesting facility',
    identifier: input.requestorNpi ? [{ system: 'http://hl7.org/fhir/sid/us-npi', value: input.requestorNpi }] : undefined,
  };
  const coverage: Coverage = {
    resourceType: 'Coverage',
    status: 'active',
    beneficiary: { reference: refs.patient },
    subscriber: { reference: refs.patient },
    subscriberId: input.memberId ?? undefined,
    payor: [{ reference: refs.insurer }],
    type: facts.coverage?.planLabel ? { text: facts.coverage.planLabel } : undefined,
  };
  const serviceRequest: ServiceRequest = {
    resourceType: 'ServiceRequest',
    status: 'active',
    intent: 'order',
    subject: { reference: refs.patient },
    code: { coding: [{ system: order.codeSystem === 'hcpcs' ? 'https://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets' : 'http://www.ama-assn.org/go/cpt', code: order.cptOrHcpcs }], text: order.text },
    ...(order.windowStart || order.dueBy ? { occurrencePeriod: { start: order.windowStart ?? undefined, end: order.dueBy ?? undefined } } : {}),
  };
  const discharge = facts.instructions[0];
  const document: DocumentReference = {
    resourceType: 'DocumentReference',
    status: 'current',
    type: { coding: [{ system: 'http://loinc.org', code: '18842-5', display: 'Discharge summary' }] },
    subject: { reference: refs.patient },
    description: discharge?.title ?? 'Discharge summary',
    content: [{ attachment: { contentType: 'text/plain', title: discharge?.title ?? 'Discharge summary' } }],
  };
  const trace = pasTraceNumber(facts, order.externalId);
  const claim: Claim = {
    resourceType: 'Claim',
    meta: { profile: [PAS_URLS.claimProfile] },
    identifier: [{ system: `urn:trnorg:${input.requestorNpi ?? 'medcomm'}`, value: trace }],
    status: 'active',
    type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claim-type', code: 'professional' }] },
    use: 'preauthorization',
    patient: { reference: refs.patient },
    created: input.now.toISOString(),
    insurer: { reference: refs.insurer },
    provider: { reference: refs.requestor },
    priority: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/processpriority', code: input.expedited ? 'stat' : 'normal' }] },
    insurance: [{ sequence: 1, focal: true, coverage: { reference: refs.coverage } }],
    diagnosis: facts.diagnoses
      .filter((d) => d.system === 'icd10cm' && d.code)
      .map((d, i) => ({ sequence: i + 1, diagnosisCodeableConcept: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: d.code! }], text: d.text } })),
    supportingInfo: discharge
      ? [{ sequence: 1, category: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claiminformationcategory', code: 'attachment' }] }, valueReference: { reference: refs.document } }]
      : undefined,
    item: [
      {
        sequence: 1,
        productOrService: serviceRequest.code!,
        ...(order.dueBy ? { servicedDate: order.dueBy.slice(0, 10) } : {}),
      },
    ],
  };

  return {
    resourceType: 'Bundle',
    meta: { profile: [PAS_URLS.requestBundleProfile] },
    identifier: { system: 'https://medcomm.ai/pas-request', value: `${trace}-${input.now.toISOString().slice(0, 10)}` },
    type: 'collection',
    timestamp: input.now.toISOString(),
    entry: [
      { fullUrl: refs.claim, resource: claim },
      { fullUrl: refs.patient, resource: patient },
      { fullUrl: refs.coverage, resource: coverage },
      { fullUrl: refs.insurer, resource: insurer },
      { fullUrl: refs.requestor, resource: requestor },
      { fullUrl: refs.serviceRequest, resource: serviceRequest },
      ...(discharge ? [{ fullUrl: refs.document, resource: document }] : []),
    ],
  };
}

/** A PAS inquiry Bundle asking about a pended request (mock convention: pend number on the item). */
export function buildPasInquiryBundle(input: BuildPasRequestInput & { administrationReferenceNumber: string }): Bundle<FhirResource> {
  const bundle = buildPasRequestBundle(input);
  const claim = bundle.entry![0].resource as Claim;
  claim.identifier = [{ ...claim.identifier![0], value: `${claim.identifier![0].value}-INQ` }];
  claim.item = [{ ...claim.item![0], extension: [{ url: PAS_URLS.administrationReferenceNumber, valueString: input.administrationReferenceNumber }] }];
  bundle.identifier = { ...bundle.identifier!, value: `${bundle.identifier!.value}-inq-${input.now.getTime()}` };
  return bundle;
}
