/**
 * Fetch one discharge's resources from an EHR (close the loop, C3.4).
 *
 * Plan §5.5 list: Patient, Encounter, Condition, MedicationRequest,
 * ServiceRequest, Appointment (future), DocumentReference (discharge doc
 * types), DiagnosticReport / Observation still pending, the transportation
 * SDOH Observation, Coverage — plus every Organization / Practitioner those
 * reference (and Organization.partOf parents, so "inside the hospital system"
 * can be decided). Searches are patient-scoped (Epic and Oracle require
 * `patient`), each is best-effort (a failed search becomes a warning, not a
 * failed ingest), and only Patient + Encounter are required.
 *
 * Never logs a resource. Binary attachment text is fetched here so the mapper
 * can stay pure.
 */
import type { DocumentReference, Encounter, FhirResource, Patient, Reference } from 'fhir/r4';

import type { FhirClient } from '../../../../../packages/common/src/fhir';

export interface FetchedDischarge {
  resources: FhirResource[];
  attachmentTexts: Record<string, string>;
  /** Resource types whose search failed (vendor quirk, 4xx) — the ingest records them. */
  warnings: string[];
}

const MAX_REFERENCED_READS = 40;

function collectReferences(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectReferences(item, out);
    return;
  }
  const ref = (value as Reference).reference;
  if (typeof ref === 'string' && /^(Organization|Practitioner)\/[A-Za-z0-9\-.]+$/.test(ref)) out.add(ref);
  for (const child of Object.values(value as Record<string, unknown>)) collectReferences(child, out);
}

export async function fetchDischargeResources(
  client: FhirClient,
  params: { patientExternalId: string; encounterExternalId: string; dischargeDocTypeCodes?: string[] }
): Promise<FetchedDischarge> {
  const patientId = params.patientExternalId.replace(/^Patient\//, '');
  const encounterId = params.encounterExternalId.replace(/^Encounter\//, '');
  const warnings: string[] = [];
  const byKey = new Map<string, FhirResource>();
  const add = (r: FhirResource) => {
    if (r.id) byKey.set(`${r.resourceType}/${r.id}`, r);
  };

  add(await client.read<Patient>('Patient', patientId));
  const encounter = await client.read<Encounter>('Encounter', encounterId);
  add(encounter);

  const searches: Array<[FhirResource['resourceType'], Record<string, string>]> = [
    ['Condition', { patient: patientId }],
    ['MedicationRequest', { patient: patientId }],
    ['ServiceRequest', { patient: patientId }],
    ['Appointment', { patient: patientId, ...(encounter.period?.start ? { date: `ge${encounter.period.start.slice(0, 10)}` } : {}) }],
    ['DocumentReference', { patient: patientId }],
    ['DiagnosticReport', { patient: patientId, status: 'registered,preliminary,partial' }],
    ['Observation', { patient: patientId, status: 'registered,preliminary' }],
    ['Observation', { patient: patientId, code: 'http://loinc.org|93030-5' }],
    ['Coverage', { beneficiary: `Patient/${patientId}` }],
  ];
  for (const [type, query] of searches) {
    try {
      const result = await client.search(type, query, { maxPages: 5 });
      for (const r of result.resources) add(r);
      if (result.truncated) warnings.push(`${type}:truncated`);
    } catch {
      warnings.push(`${type}:search_failed`);
    }
  }

  // Referenced organizations / practitioners, then their partOf parents.
  const toRead = new Set<string>();
  collectReferences([...byKey.values()], toRead);
  let reads = 0;
  while (toRead.size > 0 && reads < MAX_REFERENCED_READS) {
    const [ref] = toRead;
    toRead.delete(ref);
    if (byKey.has(ref)) continue;
    const [type, id] = ref.split('/');
    reads += 1;
    try {
      const resource = await client.read(type as 'Organization' | 'Practitioner', id);
      add(resource);
      const nested = new Set<string>();
      collectReferences(resource, nested);
      for (const n of nested) if (!byKey.has(n)) toRead.add(n);
    } catch {
      warnings.push(`${type}:read_failed`);
    }
  }
  if (toRead.size > 0) warnings.push('references:capped');

  // Discharge documents with no inline text: fetch the Binary.
  const docCodes = params.dischargeDocTypeCodes ?? ['18842-5'];
  const attachmentTexts: Record<string, string> = {};
  for (const r of byKey.values()) {
    if (r.resourceType !== 'DocumentReference') continue;
    const doc = r as DocumentReference;
    if (!(doc.type?.coding ?? []).some((c) => c.code && docCodes.includes(c.code))) continue;
    const attachment = doc.content?.[0]?.attachment;
    if (!attachment || attachment.data || !attachment.url) continue;
    if (attachment.contentType && !attachment.contentType.startsWith('text/')) continue;
    try {
      attachmentTexts[`DocumentReference/${doc.id}`] = (await client.getAttachment(attachment)).toString('utf8');
    } catch {
      warnings.push('DocumentReference:binary_failed');
    }
  }

  return { resources: [...byKey.values()], attachmentTexts, warnings };
}
