/**
 * EHR ingest: one discharge encounter in (close the loop, C3.4; FEATURE_EHR_FHIR).
 *
 * Phase 1 (always):
 *   1. fetch the discharge resources through the connection client
 *   2. hash the normalised bundle; unchanged + already ingested → 'unchanged'
 *   3. map to DischargeFacts; upsert ehr_encounters with the facts
 *   4. link the chart to an ENROLLED patient (existing link, or an existing
 *      patient with the same MRN in the connection's org). Ingest NEVER creates
 *      a patients row: every patients row is a consented enrollment other
 *      sweeps may contact. No enrolled patient → 'awaiting_enrollment', stop.
 * Phase 2 (enrolled, not opted out; also re-run from completeIngestOnEnrollment):
 *   5. coverage → patient_coverages (member id / group / DOB encrypted)
 *   6. existing pipelines, never parallel ones: the discharge document through
 *      the same parser + apply step as POST /api/patient-discharge-summary
 *      (medication rows only for the demo org, §11 item 8); visit orders →
 *      followup_requirements (source 'ehr'); appointments already on the books
 *      → scheduled_appointments + a booked requirement (bookedBy pre_existing);
 *      one coverage_observations row (source 'registration')
 *   7. planCareLoops → loops through the one writer (idempotent on spec key),
 *      only when the org is enabled for care loops
 *   8. one templated ledger line: "Read the discharge from <facility>"
 * Every phase-2 step is try/caught; a failed step leaves ingest_status 'error'
 * with the step names, and the whole ingest is safely re-runnable.
 */
import { createHash } from 'crypto';
import type { Coverage, FhirResource } from 'fhir/r4';

import { createLogger } from '../../../../../packages/common/src/logger';
import type { FhirClient } from '../../../../../packages/common/src/fhir';
import type { DischargeFacts } from '../../../../../packages/common/src/discharge-facts-types';
import type { EhrConnection, EhrEncounter, NewFollowupRequirement, Patient } from '../../../../../packages/storage/src/schema';
import type { CareLoopPolicies } from '../../../../../packages/triage/src/care-loop-policies';
import { episodeKeyFor, planCareLoops, type CareLoopOrgConfig } from '../../../../../packages/triage/src/care-loop-plan';
import type { CreateLoopInput, CreateLoopResult } from '../../../../../packages/triage/src/care-loop-state';
import { buildDischargeAutofillSuggestions, parseDischargeSummaryText } from '../discharge-parser';
import type { ApplyParsedDischargeSummaryInput } from '../discharge-summary-apply';
import { ALL_DISCHARGE_MEDICATION_BUCKETS } from '../discharge-upload-buckets';
import { mapDischargeBundle } from './discharge-facts';
import { fetchDischargeResources, type FetchedDischarge } from './fetch-discharge';
import { medicationBucketsFromFacts, renderEhrDischargeDocument } from './render-discharge-document';

const logger = createLogger('ehr-ingest');

export type IngestStatus = 'unchanged' | 'awaiting_enrollment' | 'ingested' | 'skipped' | 'error';

export interface IngestResult {
  status: IngestStatus;
  ehrEncounterId: string | null;
  patientId: string | null;
  loopsCreated: number;
  loopsExisting: number;
  failedSteps: string[];
  warnings: string[];
}

/** Everything ingest touches, injectable for tests. Defaults wire the real modules. */
export interface IngestDeps {
  now: () => Date;
  getClientFor: (connectionId: string, patientId: string | null) => Promise<{ connection: EhrConnection; client: FhirClient | null }>;
  fetchResources: (client: FhirClient | null, params: { patientExternalId: string; encounterExternalId: string; dischargeDocTypeCodes?: string[] }) => Promise<FetchedDischarge>;
  getEncounter: (connectionId: string, externalEncounterId: string) => Promise<EhrEncounter | undefined>;
  upsertEncounter: (data: Parameters<typeof import('../../../../../packages/storage/src/repositories/ehr-encounter-repository').ehrEncounterRepository.upsert>[0]) => Promise<EhrEncounter>;
  setIngestStatus: (id: string, status: EhrEncounter['ingestStatus'], error?: string | null) => Promise<void>;
  linkEncounter: (id: string, patientId: string) => Promise<void>;
  upsertExternalId: (params: { connectionId: string; resourceType: string; externalId: string; patientId?: string | null }) => Promise<{ patientId: string | null }>;
  findPatient: (id: string) => Promise<Patient | undefined>;
  findPatientByMrnInOrg: (mrn: string, organizationId: string) => Promise<Patient | undefined>;
  upsertCoverage: (input: import('../../../../../packages/storage/src/repositories/patient-coverage-repository').PatientCoverageInput) => Promise<unknown>;
  recordCoverageObservation: (data: import('../../../../../packages/storage/src/schema').NewCoverageObservation) => Promise<unknown>;
  upsertRequirement: (data: NewFollowupRequirement) => Promise<{ row: { id: string; status: string }; created: boolean }>;
  bookRequirement: (requirementId: string, scheduledAppointmentId: string) => Promise<void>;
  createScheduledAppointment: (data: import('../../../../../packages/storage/src/schema').NewScheduledAppointment) => Promise<{ id: string }>;
  applySummary: (input: ApplyParsedDischargeSummaryInput) => Promise<void>;
  getLoop: (episodeKey: string, specKey: string) => Promise<{ id: string } | undefined>;
  createLoop: (input: CreateLoopInput) => Promise<CreateLoopResult>;
  policiesForOrg: (organizationId: string) => Promise<CareLoopPolicies>;
  isDemoOrg: (organizationId: string | null) => Promise<boolean>;
  isCareLoopsOrg: (organizationId: string | null) => Promise<boolean>;
  isPriorAuthEnabled: () => boolean;
  isTeachBackEligible: (patient: Patient) => Promise<boolean>;
  logAction: (input: { patientId: string; loopId: string; summary: string }) => Promise<unknown>;
}

// ── pure helpers ────────────────────────────────────────────────────────────

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .filter((k) => k !== 'meta')
        .sort()
        .map((k) => [k, stable((value as Record<string, unknown>)[k])])
    );
  }
  return value;
}

/** sha256 of the resources with server metadata stripped and keys sorted. */
export function hashDischargeResources(resources: FhirResource[]): string {
  const sorted = [...resources].sort((a, b) => `${a.resourceType}/${a.id}`.localeCompare(`${b.resourceType}/${b.id}`));
  return createHash('sha256').update(JSON.stringify(stable(sorted))).digest('hex');
}

const ENCOUNTER_CLASS: Record<DischargeFacts['encounter']['class'], EhrEncounter['encounterClass']> = {
  emergency: 'emergency',
  inpatient: 'inpatient',
  observation: 'observation',
  other: 'other',
};

const REQUIREMENT_TYPES = new Set(['pcp', 'specialist', 'ed_recheck', 'imaging', 'lab', 'wound_check', 'virtual_urgent_care', 'ed_sports_med', 'other']);

function coverageSecretsFrom(resources: FhirResource[], facts: DischargeFacts) {
  const coverage = resources.find((r): r is Coverage => r.resourceType === 'Coverage' && `Coverage/${r.id}` === facts.coverage?.externalId);
  if (!coverage) return { memberId: null, groupNumber: null, subscriberDob: null };
  const memberId = coverage.subscriberId ?? coverage.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'MB'))?.value ?? null;
  const groupNumber = coverage.class?.find((c) => c.type?.coding?.some((cc) => cc.code === 'group'))?.value ?? null;
  const subscriberIsPatient = coverage.subscriber?.reference === facts.patient.externalId;
  return { memberId, groupNumber, subscriberDob: subscriberIsPatient ? facts.patient.birthDate : null };
}

// ── the pipeline ────────────────────────────────────────────────────────────

export async function ingestEncounter(
  params: { connectionId: string; patientExternalId: string; encounterExternalId: string },
  depsOverride: Partial<IngestDeps> = {}
): Promise<IngestResult> {
  const deps = { ...(await defaultIngestDeps()), ...depsOverride } as IngestDeps;
  const result: IngestResult = { status: 'error', ehrEncounterId: null, patientId: null, loopsCreated: 0, loopsExisting: 0, failedSteps: [], warnings: [] };
  const encounterExternalId = params.encounterExternalId.startsWith('Encounter/') ? params.encounterExternalId : `Encounter/${params.encounterExternalId}`;
  const patientExternalId = params.patientExternalId.startsWith('Patient/') ? params.patientExternalId : `Patient/${params.patientExternalId}`;

  // Phase 1 ────────────────────────────────────────────────────────────────
  const existing = await deps.getEncounter(params.connectionId, encounterExternalId);
  const { connection, client } = await deps.getClientFor(params.connectionId, existing?.patientId ?? null);
  const fetched = await deps.fetchResources(client, {
    patientExternalId,
    encounterExternalId,
    dischargeDocTypeCodes: connection.dischargeDocTypeCodes,
  });
  result.warnings = fetched.warnings;
  const hash = hashDischargeResources(fetched.resources);
  if (existing && existing.bundleSha256 === hash && existing.ingestStatus === 'ingested') {
    return { ...result, status: 'unchanged', ehrEncounterId: existing.id, patientId: existing.patientId };
  }

  const facts = mapDischargeBundle(fetched.resources, {
    connectionVendor: connection.vendor,
    dischargeDocTypeCodes: connection.dischargeDocTypeCodes,
    attachmentTexts: fetched.attachmentTexts,
  });

  // Link to an enrolled patient: an existing external-id link, else an enrolled
  // patient with the same MRN in this connection's org. Never create one.
  const link = await deps.upsertExternalId({ connectionId: connection.id, resourceType: 'Patient', externalId: patientExternalId });
  let patient: Patient | undefined = link.patientId ? await deps.findPatient(link.patientId) : undefined;
  if (!patient && facts.patient.mrn) {
    const byMrn = await deps.findPatientByMrnInOrg(facts.patient.mrn, connection.organizationId);
    if (byMrn) {
      patient = byMrn;
      await deps.upsertExternalId({ connectionId: connection.id, resourceType: 'Patient', externalId: patientExternalId, patientId: byMrn.id });
    }
  }

  const encounterRow = await deps.upsertEncounter({
    connectionId: connection.id,
    patientId: patient?.id ?? null,
    patientExternalId,
    externalEncounterId: encounterExternalId,
    encounterClass: ENCOUNTER_CLASS[facts.encounter.class],
    dischargedAt: facts.encounter.dischargeAt ? new Date(facts.encounter.dischargeAt) : null,
    facilityLabel: facts.encounter.facilityLabel,
    bundleSha256: hash,
    facts: facts as unknown as Record<string, unknown>,
  });
  result.ehrEncounterId = encounterRow.id;
  if (patient && !encounterRow.patientId) await deps.linkEncounter(encounterRow.id, patient.id);

  if (!patient) {
    await deps.setIngestStatus(encounterRow.id, 'awaiting_enrollment');
    logger.info('EHR discharge held until enrollment', { callflowEvent: 'ehr.ingest.awaiting_enrollment', ehrEncounterId: encounterRow.id });
    return { ...result, status: 'awaiting_enrollment' };
  }
  result.patientId = patient.id;
  if (patient.optOutAt) {
    await deps.setIngestStatus(encounterRow.id, 'skipped', 'patient opted out');
    return { ...result, status: 'skipped' };
  }

  // Phase 2 ────────────────────────────────────────────────────────────────
  const failed: string[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      failed.push(name);
      logger.warn('EHR ingest step failed', { step: name, ehrEncounterId: encounterRow.id, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const orgId = patient.organizationId ?? connection.organizationId;
  const isDemo = await deps.isDemoOrg(orgId);
  const now = deps.now();

  await step('coverage', async () => {
    if (!facts.coverage) return;
    await deps.upsertCoverage({
      patientId: patient!.id,
      ehrEncounterId: encounterRow.id,
      source: 'ehr_coverage',
      externalCoverageId: facts.coverage.externalId,
      payerName: facts.coverage.payerName,
      payerClass: (facts.coverage.payerClass === 'unknown' ? 'unsure' : facts.coverage.payerClass) as never,
      planLabel: facts.coverage.planLabel,
      isMedicareAdvantage: facts.coverage.isMedicareAdvantage,
      periodEnd: facts.coverage.periodEnd,
      ...coverageSecretsFrom(fetched.resources, facts),
    });
  });

  await step('coverage_observation', async () => {
    if (!facts.coverage) return;
    await deps.recordCoverageObservation({
      patientId: patient!.id,
      source: 'registration',
      payerClass: (facts.coverage.payerClass === 'unknown' ? 'unsure' : facts.coverage.payerClass) as never,
      planLabel: facts.coverage.planLabel,
      detail: 'From the hospital chart (EHR)',
    });
  });

  await step('discharge_document', async () => {
    const text = renderEhrDischargeDocument(facts, { includeMedications: isDemo });
    const parsed = parseDischargeSummaryText(text);
    const suggestions = buildDischargeAutofillSuggestions(parsed);
    await deps.applySummary({
      patient: patient!,
      parsed,
      suggestions,
      // §11 item 8: medication content from the EHR reaches the patient's record
      // (and so Heather's words) only in the demo org until Royi and Brock decide.
      medicationBuckets: isDemo ? ALL_DISCHARGE_MEDICATION_BUCKETS : [],
      syncMedicationRows: isDemo,
      ...(isDemo ? { suggestedMedicationBuckets: medicationBucketsFromFacts(facts) } : {}),
    });
  });

  const episodeKey = episodeKeyFor(connection.id, encounterExternalId);
  const requirementByOrder = new Map<string, string>();
  await step('followup_requirements', async () => {
    for (const order of facts.orders) {
      if (!order.requirementType) continue;
      const { row } = await deps.upsertRequirement({
        patientId: patient!.id,
        requirementType: (REQUIREMENT_TYPES.has(order.requirementType) ? order.requirementType : 'other') as never,
        specialty: order.specialty,
        providerName: order.performer?.label ?? null,
        dueBy: order.dueBy ? order.dueBy.slice(0, 10) : null,
        source: 'ehr',
        location: order.performer?.label ?? null,
        phone: order.performer?.phone ?? null,
      });
      requirementByOrder.set(order.externalId, row.id);
    }
  });

  await step('existing_appointments', async () => {
    for (const appt of facts.appointments) {
      // Idempotent: an appointment whose loop already exists was handled on an earlier run.
      if (await deps.getLoop(episodeKey, `followup_visit:${appt.externalId}`)) continue;
      const scheduled = await deps.createScheduledAppointment({
        patientId: patient!.id,
        appointmentType: 'follow_up_visit',
        confirmedDate: new Date(appt.start),
        provider: appt.location?.label ?? null,
        location: appt.location?.label ?? null,
        reason: 'On the hospital calendar at discharge (EHR)',
        patientConfirmed: false,
        status: 'confirmed',
        source: 'cm_scheduled',
      });
      const { row } = await deps.upsertRequirement({
        patientId: patient!.id,
        requirementType: 'other',
        specialty: null,
        providerName: appt.location?.label ?? appt.label,
        dueBy: appt.start.slice(0, 10),
        source: 'ehr',
        location: appt.location?.label ?? null,
        phone: appt.location?.phone ?? null,
      });
      if (row.status === 'unbooked') await deps.bookRequirement(row.id, scheduled.id);
      requirementByOrder.set(appt.externalId, row.id);
    }
  });

  let firstLoopId: string | null = null;
  await step('care_loops', async () => {
    if (!(await deps.isCareLoopsOrg(orgId))) return;
    const policies = await deps.policiesForOrg(orgId);
    const orgConfig: CareLoopOrgConfig = {
      priorAuthEnabled: deps.isPriorAuthEnabled(),
      teachBackEligible: await deps.isTeachBackEligible(patient!),
      diagnosisRoute: patient!.conditionRoute === 'hf' ? 'hf' : facts.encounter.class === 'emergency' ? 'ed' : null,
      planAt: now.toISOString(),
    };
    const specs = planCareLoops(facts, policies, orgConfig);
    const loopIdBySpec = new Map<string, string>();
    for (const spec of specs) {
      const created = await deps.createLoop({
        patientId: patient!.id,
        organizationId: orgId,
        ehrEncounterId: encounterRow.id,
        episodeKey,
        specKey: spec.specKey,
        kind: spec.kind,
        titleKey: spec.titleKey,
        titleParams: spec.titleParams,
        dueBy: spec.dueBy ? new Date(spec.dueBy) : null,
        nextCheckAt: new Date(spec.nextCheckAt),
        source: 'ehr',
        externalRef: spec.externalRef,
        followupRequirementId: spec.externalRef ? requirementByOrder.get(`${spec.externalRef.resourceType}/${spec.externalRef.id}`) ?? null : null,
        dependsOnLoopId: spec.dependsOnSpecKey ? loopIdBySpec.get(spec.dependsOnSpecKey) ?? null : null,
        details: spec.details,
      });
      if (!created.ok) throw new Error(`loop ${spec.specKey}: ${created.detail}`);
      loopIdBySpec.set(spec.specKey, created.loop.id);
      if (created.created) result.loopsCreated += 1;
      else result.loopsExisting += 1;
      firstLoopId ??= created.loop.id;
    }
  });

  if (result.loopsCreated > 0 && firstLoopId) {
    await step('ledger', async () => {
      const facility = facts.encounter.facilityLabel ?? 'the hospital';
      await deps.logAction({ patientId: patient!.id, loopId: firstLoopId!, summary: `Read the discharge from ${facility}.` });
    });
  }

  result.failedSteps = failed;
  result.status = failed.length ? 'error' : 'ingested';
  await deps.setIngestStatus(encounterRow.id, result.status, failed.length ? `failed steps: ${failed.join(', ')}` : null);
  logger.info('EHR discharge ingested', {
    callflowEvent: 'ehr.ingest.done',
    ehrEncounterId: encounterRow.id,
    patientId: patient.id,
    status: result.status,
    loopsCreated: result.loopsCreated,
    failedSteps: failed,
  });
  return result;
}

/**
 * Enrollment hook: link any chart held for this patient (same MRN, same org)
 * and run phase 2. Fire-and-forget from the enrollment path; never throws.
 */
export async function completeIngestOnEnrollment(
  patientId: string,
  depsOverride: Partial<IngestDeps> & {
    listAwaiting?: () => Promise<EhrEncounter[]>;
    getConnection?: (id: string) => Promise<EhrConnection | undefined>;
  } = {}
): Promise<IngestResult[]> {
  try {
    const deps = { ...(await defaultIngestDeps()), ...depsOverride } as IngestDeps;
    const patient = await deps.findPatient(patientId);
    if (!patient?.mrn) return [];
    const listAwaiting =
      depsOverride.listAwaiting ??
      (async () => (await import('../../../../../packages/storage/src/repositories/ehr-encounter-repository')).ehrEncounterRepository.listAwaitingEnrollment());
    const getConnection =
      depsOverride.getConnection ??
      (async (id: string) => (await import('../../../../../packages/storage/src/repositories/ehr-connection-repository')).ehrConnectionRepository.getById(id));
    const results: IngestResult[] = [];
    for (const encounter of await listAwaiting()) {
      const facts = encounter.facts as unknown as DischargeFacts | null;
      if (facts?.patient?.mrn !== patient.mrn) continue;
      const connection = await getConnection(encounter.connectionId);
      if (!connection || connection.organizationId !== patient.organizationId) continue;
      await deps.upsertExternalId({ connectionId: connection.id, resourceType: 'Patient', externalId: encounter.patientExternalId, patientId });
      results.push(
        await ingestEncounter(
          { connectionId: connection.id, patientExternalId: encounter.patientExternalId, encounterExternalId: encounter.externalEncounterId },
          depsOverride
        )
      );
    }
    return results;
  } catch (error) {
    logger.error('EHR ingest on enrollment failed (non-blocking)', { patientId, error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

// ── default wiring ──────────────────────────────────────────────────────────

async function defaultIngestDeps(): Promise<IngestDeps> {
  const [
    { getFhirClientForConnection },
    { ehrEncounterRepository },
    { patientExternalIdRepository },
    { patientRepository },
    { patientCoverageRepository },
    { coverageObservationRepository },
    { followupRequirementRepository },
    { scheduledAppointmentRepository },
    { applyParsedDischargeSummary },
    { careLoopRepository },
    state,
    policiesModule,
    dialTarget,
    lane,
    edLane,
    flags,
    sites,
    requirementState,
    dbModule,
    drizzle,
  ] = await Promise.all([
    import('./connection-client'),
    import('../../../../../packages/storage/src/repositories/ehr-encounter-repository'),
    import('../../../../../packages/storage/src/repositories/patient-external-id-repository'),
    import('../../../../../packages/storage/src/repositories/patient-repository'),
    import('../../../../../packages/storage/src/repositories/patient-coverage-repository'),
    import('../../../../../packages/storage/src/repositories/coverage-observation-repository'),
    import('../../../../../packages/storage/src/repositories/followup-requirement-repository'),
    import('../../../../../packages/storage/src/repositories/scheduled-appointment-repository'),
    import('../discharge-summary-apply'),
    import('../../../../../packages/storage/src/repositories/care-loop-repository'),
    import('../../../../../packages/triage/src/care-loop-state'),
    import('../../../../../packages/triage/src/care-loop-policies'),
    import('../../../../../packages/storage/src/lib/outbound-dial-target'),
    import('../../../../../packages/storage/src/lib/care-loops-lane'),
    import('../../../../../packages/storage/src/lib/ed-transitions-lane'),
    import('../feature-flags'),
    import('../../../../../packages/triage/src/heather-action-sites'),
    import('../../../../../packages/triage/src/followup-requirement-state'),
    import('../../../../../packages/storage/src/db'),
    import('drizzle-orm'),
  ]);
  return {
    now: () => new Date(),
    getClientFor: async (connectionId, patientId) => {
      const { client, connection } = await getFhirClientForConnection(connectionId, { patientId });
      return { connection, client };
    },
    fetchResources: (client, fetchParams) => {
      if (!client) throw new Error('no FHIR client');
      return fetchDischargeResources(client, fetchParams);
    },
    getEncounter: (c, e) => ehrEncounterRepository.get(c, e),
    upsertEncounter: (data) => ehrEncounterRepository.upsert(data),
    setIngestStatus: (id, status, error) => ehrEncounterRepository.setIngestStatus(id, status, error),
    linkEncounter: (id, patientId) => ehrEncounterRepository.linkPatient(id, patientId),
    upsertExternalId: (p) => patientExternalIdRepository.upsert(p),
    findPatient: (id) => patientRepository.findById(id),
    findPatientByMrnInOrg: async (mrn, organizationId) => {
      const { db, patients } = dbModule;
      const [row] = await db
        .select()
        .from(patients)
        .where(drizzle.and(drizzle.eq(patients.mrn, mrn), drizzle.eq(patients.organizationId, organizationId)))
        .limit(1);
      return row;
    },
    upsertCoverage: (input) => patientCoverageRepository.upsert(input),
    recordCoverageObservation: (data) => coverageObservationRepository.record(data),
    upsertRequirement: (data) => followupRequirementRepository.upsertFromDischarge(data),
    bookRequirement: async (requirementId, scheduledAppointmentId) => {
      await requirementState.transitionRequirementState(requirementId, 'booked', { bookedBy: 'pre_existing', scheduledAppointmentId });
    },
    createScheduledAppointment: (data) => scheduledAppointmentRepository.create(data),
    applySummary: (input) => applyParsedDischargeSummary(input),
    getLoop: (episodeKey, specKey) => careLoopRepository.getByEpisodeSpec(episodeKey, specKey),
    createLoop: (input) => state.createLoopFromSpec(input),
    policiesForOrg: (orgId) => policiesModule.policiesForOrg(orgId),
    isDemoOrg: (orgId) => dialTarget.isDemoOrganizationId(orgId),
    isCareLoopsOrg: (orgId) => lane.isCareLoopsOrg(orgId),
    isPriorAuthEnabled: () => flags.isFeatureEnabled('FEATURE_PRIOR_AUTH'),
    isTeachBackEligible: async (patient) =>
      flags.isFeatureEnabled('FEATURE_ED_TEACHBACK_V2') &&
      patient.language === 'en' &&
      (Boolean(patient.edDiagnosis) || (await edLane.isEdTransitionsLanePatient(patient.id))),
    logAction: (input) => sites.logCareLoopAction({ patientId: input.patientId, loopId: input.loopId, kind: 'found', summary: input.summary }),
  };
}
