/**
 * DischargeFacts — what one EHR discharge says, in the shape the rest of the
 * system uses (close the loop, C3.2). TYPES ONLY: the pure planner and ladder
 * (packages/triage) and the PA builder (packages/common) import this without
 * reaching into apps/. The mapper that produces it is
 * apps/api/src/lib/ehr/discharge-facts.ts.
 *
 * Stored on ehr_encounters.facts. It carries the patient's name, DOB and phone
 * (the chart's own identifiers, needed to enroll and to call), but NEVER a
 * member id, group number or subscriber DOB: those go straight from the FHIR
 * Coverage into patient_coverages, encrypted.
 */

export type DischargeEncounterClass = 'inpatient' | 'emergency' | 'observation' | 'other';
export type DischargeOrderKind = 'referral' | 'imaging' | 'lab' | 'dme' | 'home_health' | 'therapy' | 'other';
export type DischargeMedicationChange = 'new' | 'changed' | 'continued' | 'stopped' | 'unknown';
export type DischargeCodeSystem = 'cpt' | 'hcpcs' | 'loinc' | 'snomed' | 'rxnorm' | 'icd10cm' | 'local' | 'other';

/** An outside party Heather may call (clinic, pharmacy, supplier, agency, ride line). */
export interface DischargeParty {
  /** FHIR reference, e.g. `Organization/demo-a-pharmacy`. */
  ref: string;
  label: string;
  phone: string | null;
  /** Demo role key from the demo-role-key extension (demo bundles only). */
  roleKey: string | null;
  /** Inside the discharging hospital system (Organization.partOf). null = unknown. */
  sameSystem: boolean | null;
}

export interface DischargeFacts {
  version: 1;
  patient: {
    externalId: string;
    mrn: string | null;
    firstName: string | null;
    lastName: string | null;
    birthDate: string | null;
    phone: string | null;
    phoneRoleKey: string | null;
    /** BCP-47 primary tag of the preferred language, e.g. `en`, `es`. */
    language: string | null;
  };
  encounter: {
    externalId: string;
    class: DischargeEncounterClass;
    dischargeAt: string | null;
    admitAt: string | null;
    facilityLabel: string | null;
    facilityRef: string | null;
    disposition: string | null;
  };
  diagnoses: Array<{ code: string | null; system: DischargeCodeSystem | null; text: string; primary: boolean }>;
  medications: Array<{
    externalId: string;
    rxnorm: string | null;
    name: string;
    sig: string | null;
    status: string;
    change: DischargeMedicationChange;
    /** Antibiotic, anticoagulant or insulin (config/ehr-order-kind-map.json criticalStart). */
    criticalStart: boolean;
    pharmacy: DischargeParty | null;
    prescriberLabel: string | null;
  }>;
  orders: Array<{
    externalId: string;
    kind: DischargeOrderKind;
    code: string | null;
    codeSystem: DischargeCodeSystem | null;
    /** The CPT/HCPCS code when the order carries one (prior auth reads this). */
    cptOrHcpcs: string | null;
    text: string;
    /** Short patient-safe label from the order-kind map, e.g. "stress test". */
    label: string;
    specialty: string | null;
    /** followup_requirements.requirement_type this order becomes, when it is a visit. */
    requirementType: string | null;
    performer: DischargeParty | null;
    windowStart: string | null;
    dueBy: string | null;
    /** How the kind was decided. `unmapped` orders are reported, not dropped. */
    mapSource: 'code' | 'category' | 'text' | 'unmapped';
  }>;
  appointments: Array<{
    externalId: string;
    start: string;
    status: string;
    label: string;
    location: DischargeParty | null;
  }>;
  pendingResults: Array<{
    externalId: string;
    resourceType: 'DiagnosticReport' | 'Observation';
    code: string | null;
    text: string;
    status: string;
    orderedByLabel: string | null;
  }>;
  coverage: {
    externalId: string | null;
    payerName: string | null;
    /** normalizePayerClass output: commercial | medicare | medicaid | uninsured | unknown. */
    payerClass: string;
    planLabel: string | null;
    isMedicareAdvantage: boolean | null;
    memberIdPresent: boolean;
    periodEnd: string | null;
  } | null;
  instructions: Array<{ docRef: string; title: string | null; text: string | null }>;
  pcp: DischargeParty | null;
  flags: { noCar: boolean };
  /** External ids of orders no rule recognised (kind 'other'). */
  unmappedOrders: string[];
}
