/**
 * Per-vendor quirks for the FHIR R4 client. The client is one vendor-neutral
 * implementation; a profile only changes paging and which searches are safe to
 * send. Vendor name never grants anything (writes are gated by host allow-list
 * in client.ts, not here).
 *
 * The Epic and Oracle rows are conservative starting points taken from each
 * vendor's public R4 documentation and the open-sandbox behaviour seen on
 * 2026-09-26 (Oracle's Encounter search requires `patient` or `_id`). C3.1
 * re-checks every row against the live CapabilityStatement before polling
 * relies on it.
 */

export type FhirVendorProfileId = 'hapi_local' | 'epic' | 'oracle' | 'smart_sandbox' | 'fhir_generic';

export interface FhirVendorProfile {
  id: FhirVendorProfileId;
  label: string;
  /** `_count` sent on searches. */
  pageSize: number;
  /** Hard cap on `next` links followed per search. */
  maxPages: number;
  encounterSearch: {
    /** Server rejects Encounter searches without `patient` (poll falls back to per-linked-patient). */
    requiresPatient: boolean;
    supportsDate: boolean;
    supportsClass: boolean;
    supportsStatus: boolean;
  };
  /**
   * How DocumentReference text arrives: `inline_or_binary` = `attachment.data`
   * when present, else `attachment.url`; `binary` = always a Binary URL.
   */
  documentContent: 'inline_or_binary' | 'binary';
  /** Scopes requested at the token endpoint (Epic takes scopes from the app registration). */
  defaultScopes: string | null;
}

const READ_SCOPES = [
  'Patient',
  'Encounter',
  'Condition',
  'MedicationRequest',
  'ServiceRequest',
  'Appointment',
  'DocumentReference',
  'DiagnosticReport',
  'Observation',
  'Coverage',
  'Organization',
  'Practitioner',
  'Binary',
]
  .map((type) => `system/${type}.read`)
  .join(' ');

export const FHIR_VENDOR_PROFILES: Record<FhirVendorProfileId, FhirVendorProfile> = {
  hapi_local: {
    id: 'hapi_local',
    label: 'Local HAPI FHIR (demo hospital)',
    pageSize: 100,
    maxPages: 20,
    encounterSearch: { requiresPatient: false, supportsDate: true, supportsClass: true, supportsStatus: true },
    documentContent: 'inline_or_binary',
    defaultScopes: null,
  },
  epic: {
    id: 'epic',
    label: 'Epic on FHIR',
    pageSize: 50,
    maxPages: 10,
    encounterSearch: { requiresPatient: true, supportsDate: true, supportsClass: false, supportsStatus: false },
    documentContent: 'binary',
    defaultScopes: null,
  },
  oracle: {
    id: 'oracle',
    label: 'Oracle Health (Cerner) Millennium',
    pageSize: 50,
    maxPages: 10,
    encounterSearch: { requiresPatient: true, supportsDate: true, supportsClass: false, supportsStatus: false },
    documentContent: 'binary',
    defaultScopes: READ_SCOPES,
  },
  smart_sandbox: {
    id: 'smart_sandbox',
    label: 'SMART Health IT sandbox',
    pageSize: 50,
    maxPages: 10,
    encounterSearch: { requiresPatient: false, supportsDate: true, supportsClass: true, supportsStatus: true },
    documentContent: 'inline_or_binary',
    defaultScopes: READ_SCOPES,
  },
  fhir_generic: {
    id: 'fhir_generic',
    label: 'Generic FHIR R4',
    pageSize: 50,
    maxPages: 10,
    encounterSearch: { requiresPatient: true, supportsDate: false, supportsClass: false, supportsStatus: false },
    documentContent: 'inline_or_binary',
    defaultScopes: READ_SCOPES,
  },
};

export function getFhirVendorProfile(id: FhirVendorProfileId | string | null | undefined): FhirVendorProfile {
  return FHIR_VENDOR_PROFILES[(id ?? 'fhir_generic') as FhirVendorProfileId] ?? FHIR_VENDOR_PROFILES.fhir_generic;
}
