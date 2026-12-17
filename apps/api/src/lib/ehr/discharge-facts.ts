/**
 * Pure mapper: FHIR R4 discharge resources → DischargeFacts (close the loop,
 * C3.2). No DB, no clock, no network: the same resources always give the same
 * facts. Ingest (C3.4) fetches the resources and any Binary attachment text,
 * then calls this.
 *
 * Order kinds come from config/ehr-order-kind-map.json (code, then category,
 * then a text rule as a last resort). An order nothing recognises becomes kind
 * 'other' and is listed in `unmappedOrders` — reported, never dropped.
 *
 * Member ids never enter the facts: Coverage contributes the payer label,
 * class, plan label and `memberIdPresent` only.
 */
import type {
  CodeableConcept,
  Condition,
  Coverage,
  DiagnosticReport,
  DocumentReference,
  Encounter,
  FhirResource,
  MedicationRequest,
  Observation,
  Organization,
  Patient,
  Practitioner,
  ServiceRequest,
  Appointment,
  ContactPoint,
  Extension,
} from 'fhir/r4';

import orderKindMapJson from '../../../../../config/ehr-order-kind-map.json';
import type {
  DischargeCodeSystem,
  DischargeEncounterClass,
  DischargeFacts,
  DischargeMedicationChange,
  DischargeOrderKind,
  DischargeParty,
} from '../../../../../packages/common/src/discharge-facts-types';
import { normalizePayerClass } from '../../../../../packages/triage/src/coverage-status';

export const ROLE_KEY_EXTENSION = 'https://medcomm.ai/fhir/StructureDefinition/demo-role-key';
export const MEDICATION_CHANGE_EXTENSION = 'https://medcomm.ai/fhir/StructureDefinition/discharge-medication-change';

type OrderKindMap = typeof orderKindMapJson;
type CodeRule = { system: string; code: string; kind: string; label: string; requirementType?: string | null; specialty?: string };

const SYSTEM_ALIASES: Record<string, DischargeCodeSystem> = {
  'http://www.ama-assn.org/go/cpt': 'cpt',
  'urn:oid:2.16.840.1.113883.6.12': 'cpt',
  'https://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets': 'hcpcs',
  'urn:oid:2.16.840.1.113883.6.285': 'hcpcs',
  'http://loinc.org': 'loinc',
  'http://snomed.info/sct': 'snomed',
  'http://www.nlm.nih.gov/research/umls/rxnorm': 'rxnorm',
  'http://hl7.org/fhir/sid/icd-10-cm': 'icd10cm',
};

function codeSystemOf(system: string | undefined): DischargeCodeSystem | null {
  if (!system) return null;
  if (SYSTEM_ALIASES[system]) return SYSTEM_ALIASES[system];
  if (system.startsWith('https://medcomm.ai/')) return 'local';
  return 'other';
}

function textOf(concept: CodeableConcept | undefined): string | null {
  return concept?.text ?? concept?.coding?.find((c) => c.display)?.display ?? null;
}

function roleKeyOf(extensions: Extension[] | undefined): string | null {
  return extensions?.find((e) => e.url === ROLE_KEY_EXTENSION)?.valueCode ?? null;
}

function phoneOf(telecom: ContactPoint[] | undefined): { phone: string | null; roleKey: string | null } {
  const phone = telecom?.find((t) => t.system === 'phone');
  return { phone: phone?.value ?? null, roleKey: roleKeyOf(phone?.extension) };
}

function refId(reference: string | undefined): string | null {
  if (!reference) return null;
  const parts = reference.split('/');
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : reference;
}

export interface MapDischargeOptions {
  /** ehr_connections.vendor — reserved for vendor quirks (Epic/Oracle med-change inference). */
  connectionVendor?: string;
  /** The discharging hospital system's Organization reference; default Encounter.serviceProvider. */
  dischargingSystemRef?: string | null;
  /** DocumentReference type codes that count as discharge instructions (default LOINC 18842-5). */
  dischargeDocTypeCodes?: string[];
  /** Text of attachments the caller already fetched from Binary, keyed by DocumentReference ref. */
  attachmentTexts?: Record<string, string>;
  orderKindMap?: OrderKindMap;
}

export function mapDischargeBundle(resources: FhirResource[], options: MapDischargeOptions = {}): DischargeFacts {
  const map = options.orderKindMap ?? orderKindMapJson;
  const byRef = new Map<string, FhirResource>();
  for (const r of resources) if (r.id) byRef.set(`${r.resourceType}/${r.id}`, r);
  const all = <T extends FhirResource>(type: T['resourceType']) => resources.filter((r): r is T => r.resourceType === type);
  const get = <T extends FhirResource>(reference: string | undefined): T | undefined => {
    const key = refId(reference);
    return key ? (byRef.get(key) as T | undefined) : undefined;
  };

  const encounter = all<Encounter>('Encounter')[0];
  const patient = all<Patient>('Patient')[0];
  if (!encounter || !patient) throw new Error('discharge bundle needs a Patient and an Encounter');
  const encounterRef = `Encounter/${encounter.id}`;
  const systemRef = options.dischargingSystemRef ?? refId(encounter.serviceProvider?.reference) ?? null;

  function inSystem(org: Organization | undefined): boolean | null {
    if (!org || !systemRef) return null;
    const ref = `Organization/${org.id}`;
    if (ref === systemRef) return true;
    let parent = org.partOf?.reference ? refId(org.partOf.reference) : null;
    for (let depth = 0; parent && depth < 5; depth++) {
      if (parent === systemRef) return true;
      parent = refId(get<Organization>(parent)?.partOf?.reference) ?? null;
    }
    return false;
  }

  function party(reference: string | undefined): DischargeParty | null {
    const target = get<Organization | Practitioner>(reference);
    if (!target) return null;
    const ref = `${target.resourceType}/${target.id}`;
    if (target.resourceType === 'Organization') {
      const { phone, roleKey } = phoneOf(target.telecom);
      return { ref, label: target.name ?? 'Unnamed organization', phone, roleKey, sameSystem: inSystem(target) };
    }
    const name = target.name?.[0];
    const label = [name?.prefix?.join(' '), name?.given?.join(' '), name?.family].filter(Boolean).join(' ') || 'Unnamed clinician';
    const { phone, roleKey } = phoneOf(target.telecom);
    return { ref, label, phone, roleKey, sameSystem: null };
  }

  // ── patient ──
  const mrn = patient.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'MR'))?.value ?? null;
  const officialName = patient.name?.find((n) => n.use === 'official') ?? patient.name?.[0];
  const preferredLanguage =
    patient.communication?.find((c) => c.preferred)?.language ?? patient.communication?.[0]?.language;
  const patientPhone = phoneOf(patient.telecom);

  // ── encounter ──
  const classCode = encounter.class?.code ?? '';
  const encounterClass: DischargeEncounterClass =
    classCode === 'EMER' ? 'emergency' : ['IMP', 'ACUTE', 'NONAC'].includes(classCode) ? 'inpatient' : classCode === 'OBSENC' ? 'observation' : 'other';
  const facility = get<Organization>(encounter.serviceProvider?.reference);

  // ── diagnoses ──
  const primaryRefs = new Set(
    (encounter.diagnosis ?? []).filter((d) => d.rank === 1).map((d) => refId(d.condition?.reference)).filter(Boolean) as string[]
  );
  const diagnoses = all<Condition>('Condition')
    .filter((c) => (c.clinicalStatus?.coding?.[0]?.code ?? 'active') === 'active')
    .map((c) => {
      const coding = c.code?.coding?.[0];
      return {
        code: coding?.code ?? null,
        system: codeSystemOf(coding?.system),
        text: textOf(c.code) ?? 'Unnamed condition',
        primary: primaryRefs.has(`Condition/${c.id}`),
      };
    })
    .sort((a, b) => Number(b.primary) - Number(a.primary));

  // ── medications ──
  const critical = map.criticalStart;
  const criticalWords = [...critical.antibiotic, ...critical.anticoagulant, ...critical.insulin].map((w) => w.toLowerCase());
  const medications = all<MedicationRequest>('MedicationRequest').map((m) => {
    const rx = m.medicationCodeableConcept?.coding?.find((c) => codeSystemOf(c.system) === 'rxnorm');
    const name = textOf(m.medicationCodeableConcept) ?? rx?.display ?? 'Unnamed medicine';
    const extensionChange = m.extension?.find((e) => e.url === MEDICATION_CHANGE_EXTENSION)?.valueCode as DischargeMedicationChange | undefined;
    const change: DischargeMedicationChange =
      m.status === 'stopped' || m.status === 'cancelled'
        ? 'stopped'
        : extensionChange && ['new', 'changed', 'continued', 'stopped'].includes(extensionChange)
          ? extensionChange
          : m.priorPrescription
            ? 'changed'
            : 'unknown';
    const haystack = `${name} ${rx?.display ?? ''}`.toLowerCase();
    const prescriber = party(m.requester?.reference);
    return {
      externalId: `MedicationRequest/${m.id}`,
      rxnorm: rx?.code ?? null,
      name,
      sig: m.dosageInstruction?.[0]?.text ?? null,
      status: m.status,
      change,
      criticalStart: criticalWords.some((w) => new RegExp(`\\b${w}\\b`).test(haystack)),
      pharmacy: party(m.dispenseRequest?.performer?.reference),
      prescriberLabel: prescriber?.label ?? null,
    };
  });

  // ── orders ──
  const codeRules = map.codes as CodeRule[];
  const unmappedOrders: string[] = [];
  const orders = all<ServiceRequest>('ServiceRequest')
    .filter((s) => ['active', 'on-hold', 'draft'].includes(s.status))
    .map((s) => {
      const externalId = `ServiceRequest/${s.id}`;
      const codings = s.code?.coding ?? [];
      const text = textOf(s.code) ?? 'Unnamed order';
      let kind: DischargeOrderKind = 'other';
      let mapSource: 'code' | 'category' | 'text' | 'unmapped' = 'unmapped';
      let label = text;
      let requirementType: string | null = null;
      let specialty: string | null = null;
      const codeRule = codings.map((c) => codeRules.find((r) => r.system === c.system && r.code === c.code)).find(Boolean);
      if (codeRule) {
        kind = codeRule.kind as DischargeOrderKind;
        mapSource = 'code';
        label = codeRule.label;
        requirementType = codeRule.requirementType ?? null;
        specialty = codeRule.specialty ?? null;
      } else {
        const categoryRule = (s.category ?? [])
          .flatMap((c) => c.coding ?? [])
          .map((c) => map.categories.find((r) => r.system === c.system && r.code === c.code))
          .find(Boolean);
        if (categoryRule) {
          kind = categoryRule.kind as DischargeOrderKind;
          mapSource = 'category';
        } else {
          const haystack = `${text} ${(s.category ?? []).map((c) => textOf(c) ?? '').join(' ')}`.toLowerCase();
          const textRule = map.textRules.find((r) => new RegExp(r.pattern, 'i').test(haystack));
          if (textRule) {
            kind = textRule.kind as DischargeOrderKind;
            mapSource = 'text';
          }
        }
        if (kind === 'imaging') requirementType = 'imaging';
        if (kind === 'lab') requirementType = 'lab';
        if (kind === 'referral') requirementType = 'specialist';
      }
      if (kind === 'other') unmappedOrders.push(externalId);
      const cpt = codings.find((c) => ['cpt', 'hcpcs'].includes(codeSystemOf(c.system) ?? ''));
      const primary = cpt ?? codings[0];
      return {
        externalId,
        kind,
        code: primary?.code ?? null,
        codeSystem: codeSystemOf(primary?.system),
        cptOrHcpcs: cpt?.code ?? null,
        text,
        label,
        specialty,
        requirementType,
        performer: party(s.performer?.[0]?.reference),
        windowStart: s.occurrencePeriod?.start ?? null,
        dueBy: s.occurrencePeriod?.end ?? s.occurrenceDateTime ?? null,
        mapSource,
      };
    });

  // ── appointments already on the books ──
  const appointments = all<Appointment>('Appointment')
    .filter((a) => ['booked', 'pending', 'proposed', 'arrived'].includes(a.status) && a.start)
    .map((a) => ({
      externalId: `Appointment/${a.id}`,
      start: a.start!,
      status: a.status,
      label: textOf(a.serviceType?.[0]) ?? a.description ?? 'Appointment',
      location: party(a.participant?.find((p) => /^(Location|Organization|Practitioner)\//.test(p.actor?.reference ?? ''))?.actor?.reference),
    }))
    .sort((a, b) => a.start.localeCompare(b.start));

  // ── results still pending at discharge ──
  const pendingStatuses = ['registered', 'preliminary', 'partial'];
  const reportResultRefs = new Set(
    all<DiagnosticReport>('DiagnosticReport').flatMap((d) => (d.result ?? []).map((r) => refId(r.reference))).filter(Boolean) as string[]
  );
  const pendingResults = [
    ...all<DiagnosticReport>('DiagnosticReport')
      .filter((d) => pendingStatuses.includes(d.status))
      .map((d) => ({
        externalId: `DiagnosticReport/${d.id}`,
        resourceType: 'DiagnosticReport' as const,
        code: d.code?.coding?.[0]?.code ?? null,
        text: textOf(d.code) ?? 'Test result',
        status: d.status,
        orderedByLabel: party(d.resultsInterpreter?.[0]?.reference ?? d.performer?.[0]?.reference)?.label ?? null,
      })),
    ...all<Observation>('Observation')
      .filter((o) => pendingStatuses.includes(o.status) && !reportResultRefs.has(`Observation/${o.id}`))
      .filter((o) => o.category?.some((c) => c.coding?.some((cc) => cc.code === 'laboratory')) ?? false)
      .map((o) => ({
        externalId: `Observation/${o.id}`,
        resourceType: 'Observation' as const,
        code: o.code?.coding?.[0]?.code ?? null,
        text: textOf(o.code) ?? 'Test result',
        status: o.status,
        orderedByLabel: party(o.performer?.[0]?.reference)?.label ?? null,
      })),
  ];

  // ── coverage (no member id ever leaves this block) ──
  const coverageResource =
    all<Coverage>('Coverage').find((c) => c.status === 'active') ?? all<Coverage>('Coverage')[0];
  let coverage: DischargeFacts['coverage'] = null;
  if (coverageResource) {
    const payer = get<Organization>(coverageResource.payor?.[0]?.reference);
    const typeText = textOf(coverageResource.type);
    const planClass = coverageResource.class?.find((c) => c.type?.coding?.some((cc) => cc.code === 'plan'));
    const planLabel = typeText ?? planClass?.name ?? null;
    const payerClass = normalizePayerClass([typeText, payer?.name].filter(Boolean).join(' '));
    const typeCode = coverageResource.type?.coding?.find((c) => c.system === 'urn:oid:2.16.840.1.113883.3.221.5')?.code ?? '';
    const haystack = `${typeText ?? ''} ${planClass?.name ?? ''} ${payer?.name ?? ''}`.toLowerCase();
    const isMedicareAdvantage =
      payerClass !== 'medicare'
        ? null
        : /^11/.test(typeCode) || /\b(medicare advantage|mapd?|part c)\b/.test(haystack)
          ? true
          : /^12/.test(typeCode) || /\boriginal medicare\b|\bpart a\b|\bpart b\b/.test(haystack)
            ? false
            : null;
    coverage = {
      externalId: coverageResource.id ? `Coverage/${coverageResource.id}` : null,
      payerName: payer?.name ?? null,
      payerClass,
      planLabel,
      isMedicareAdvantage,
      memberIdPresent: Boolean(coverageResource.subscriberId || coverageResource.identifier?.some((i) => i.type?.coding?.some((c) => c.code === 'MB'))),
      periodEnd: coverageResource.period?.end ?? null,
    };
  }

  // ── discharge instructions ──
  const docCodes = options.dischargeDocTypeCodes ?? ['18842-5'];
  const instructions = all<DocumentReference>('DocumentReference')
    .filter((d) => d.status === 'current' && (d.type?.coding ?? []).some((c) => c.code && docCodes.includes(c.code)))
    .filter((d) => !d.context?.encounter?.length || d.context.encounter.some((e) => refId(e.reference) === encounterRef))
    .map((d) => {
      const ref = `DocumentReference/${d.id}`;
      const attachment = d.content?.[0]?.attachment;
      const inline = attachment?.data && (attachment.contentType ?? 'text/plain').startsWith('text/')
        ? Buffer.from(attachment.data, 'base64').toString('utf8')
        : null;
      return { docRef: ref, title: attachment?.title ?? d.description ?? null, text: inline ?? options.attachmentTexts?.[ref] ?? null };
    });

  // ── PCP ──
  const pcp = party(patient.generalPractitioner?.[0]?.reference);

  // ── flags ──
  const noCar = all<Observation>('Observation').some((o) => {
    const transportQuestion = o.code?.coding?.some((c) => c.system === 'http://loinc.org' && c.code === '93030-5');
    const saidYes = o.valueCodeableConcept?.coding?.some((c) => c.code === 'LA33-6');
    const noteSaysNoCar = (o.note ?? []).some((n) => /\b(no car|does not have a car|doesn't have a car|lack of transportation)\b/i.test(n.text ?? ''));
    return (transportQuestion && saidYes) || noteSaysNoCar;
  });

  return {
    version: 1,
    patient: {
      externalId: `Patient/${patient.id}`,
      mrn,
      firstName: officialName?.given?.[0] ?? null,
      lastName: officialName?.family ?? null,
      birthDate: patient.birthDate ?? null,
      phone: patientPhone.phone,
      phoneRoleKey: patientPhone.roleKey,
      language: preferredLanguage?.coding?.[0]?.code?.split('-')[0]?.toLowerCase() ?? null,
    },
    encounter: {
      externalId: encounterRef,
      class: encounterClass,
      dischargeAt: encounter.period?.end ?? null,
      admitAt: encounter.period?.start ?? null,
      facilityLabel: facility?.name ?? null,
      facilityRef: facility ? `Organization/${facility.id}` : null,
      disposition: encounter.hospitalization?.dischargeDisposition?.coding?.[0]?.code ?? null,
    },
    diagnoses,
    medications,
    orders,
    appointments,
    pendingResults,
    coverage,
    instructions,
    pcp,
    flags: { noCar },
    unmappedOrders,
  };
}

/** Pure: the order kinds that are visits (followup_visit loops / followup_requirements). */
export function isVisitOrder(kind: DischargeOrderKind): boolean {
  return kind === 'referral' || kind === 'imaging' || kind === 'lab' || kind === 'therapy';
}
