/**
 * The care-loop worker's seam to the rest of the system (close the loop, C5.2).
 * Every read and every write the worker makes goes through this one object, so
 * the worker and its tests share one contract and the default wiring shows, in
 * one place, which EXISTING rail each step uses: the one writer for loops, the
 * care-loop ledger helpers, the coordinator-call pipeline, the eligibility
 * seam, followup routing, and addTouchpointToProtocol.
 */
import type { FhirResource } from 'fhir/r4';

import type { EligibilityResult } from '../../../../../packages/common/src/eligibility';
import type {
  CareLoop,
  CoordinatorAppointmentRequest,
  EhrConnection,
  EhrEncounter,
  HeatherAction,
  NewCoordinatorAppointmentRequest,
  Patient,
} from '../../../../../packages/storage/src/schema';
import type { PatientCoverageSummary } from '../../../../../packages/storage/src/repositories/patient-coverage-repository';
import type { CareLoopPolicies } from '../../../../../packages/triage/src/care-loop-policies';
import type * as LoopState from '../../../../../packages/triage/src/care-loop-state';
import type * as Sites from '../../../../../packages/triage/src/heather-action-sites';

export interface CareLoopRequirementView {
  id: string;
  status: 'unbooked' | 'booked' | 'attended' | 'missed' | 'waived' | 'cancelled';
  routedAt: Date | null;
  routing: Record<string, unknown> | null;
  coordinatorRequestId: string | null;
  appointmentAt: string | null;
}

export interface CareLoopWorkerDeps {
  isEnabled(): boolean;
  isCareLoopsOrg(organizationId: string): Promise<boolean>;
  isOutreachOnHold(): Promise<boolean>;
  listDue(now: Date, limit: number): Promise<CareLoop[]>;
  claim(loop: CareLoop, leaseUntil: Date): Promise<CareLoop | null>;
  getLoop(id: string): Promise<CareLoop | undefined>;
  getLoopByEpisodeSpec(episodeKey: string, specKey: string): Promise<CareLoop | undefined>;
  getPatient(id: string): Promise<Patient | undefined>;
  getPolicies(organizationId: string): Promise<CareLoopPolicies>;
  getEhrEncounter(id: string): Promise<EhrEncounter | undefined>;
  getConnection(id: string): Promise<EhrConnection | undefined>;
  /** One FHIR read through the audited connection client. */
  readEhr(connectionId: string, ref: { resourceType: string; id: string }, scope: { patientId: string; careLoopId: string }): Promise<FhirResource | null>;
  /** MedicationDispense for one MedicationRequest (status completed = dispensed). */
  dispensesFor(connectionId: string, medicationRequestRef: string, scope: { patientId: string; careLoopId: string }): Promise<FhirResource[]>;
  getRequirement(id: string): Promise<CareLoopRequirementView | undefined>;
  getCoordinatorRequest(id: string): Promise<CoordinatorAppointmentRequest | undefined>;
  listActionsForLoop(loopId: string): Promise<HeatherAction[]>;
  getCoverage(patientId: string): Promise<PatientCoverageSummary | undefined>;
  checkEligibility(patient: Patient, loopId: string): Promise<EligibilityResult>;
  recordCoverageCheck(coverageId: string, result: { status: 'active' | 'inactive' | 'unknown'; benefits?: Record<string, unknown>; at: Date }): Promise<void>;
  getTeachBackBestScore(patientId: string): Promise<number | null>;
  findTransportDestination(organizationId: string): Promise<{ label: string; phone: string } | null>;
  createCoordinatorRequest(data: NewCoordinatorAppointmentRequest): Promise<{ id: string }>;
  markRequirementRoutedToOrder(requirementId: string, requestId: string, routing: Record<string, unknown>, at: Date): Promise<void>;
  routeRequirements(patientId: string, now: Date): Promise<void>;
  findNextTouchpointAt(patientId: string, now: Date): Promise<Date | null>;
  addPatientCheckTouchpoint(patientId: string, scheduledAt: Date): Promise<'added' | 'no_protocol' | 'refused'>;
  paInquire(loop: CareLoop, patient: Patient, now: Date, nextCheckAt: Date): Promise<void>;
  executeProposals(now: Date): Promise<Record<string, number>>;
  /** C7.3: the handoff as a FHIR Task in the EHR (write mode + allow-list + hold checked inside). Fire-and-forget. */
  writeHandoffTask?(loop: CareLoop, reason: string, summary: string, now: Date): Promise<unknown>;
  state: Pick<typeof LoopState, 'transitionLoopState' | 'updateLoopDetails' | 'recordLoopAttempt' | 'recordPatientAsk' | 'applyLoopEvidence' | 'createLoopFromSpec'>;
  ledger: Pick<typeof Sites, 'logCareLoopAction' | 'logCareLoopHandoff' | 'logCareLoopProposal'>;
}

export async function defaultCareLoopWorkerDeps(): Promise<CareLoopWorkerDeps> {
  const [
    flags,
    lane,
    hold,
    { careLoopRepository },
    { patientRepository },
    policies,
    { ehrEncounterRepository },
    { ehrConnectionRepository },
    { followupRequirementRepository },
    { scheduledAppointmentRepository },
    { coordinatorAppointmentRequestRepository },
    { heatherActionRepository },
    { patientCoverageRepository },
    { patientProtocolRepository },
    { followupDestinationRepository },
    { integrationCallRepository },
    eligibility,
    dialTarget,
    connectionClient,
    state,
    sites,
    dbModule,
    drizzle,
  ] = await Promise.all([
    import('../feature-flags'),
    import('../../../../../packages/storage/src/lib/care-loops-lane'),
    import('../../../../../packages/storage/src/lib/outreach-hold'),
    import('../../../../../packages/storage/src/repositories/care-loop-repository'),
    import('../../../../../packages/storage/src/repositories/patient-repository'),
    import('../../../../../packages/triage/src/care-loop-policies'),
    import('../../../../../packages/storage/src/repositories/ehr-encounter-repository'),
    import('../../../../../packages/storage/src/repositories/ehr-connection-repository'),
    import('../../../../../packages/storage/src/repositories/followup-requirement-repository'),
    import('../../../../../packages/storage/src/repositories/scheduled-appointment-repository'),
    import('../../../../../packages/storage/src/repositories/coordinator-appointment-request-repository'),
    import('../../../../../packages/storage/src/repositories/heather-action-repository'),
    import('../../../../../packages/storage/src/repositories/patient-coverage-repository'),
    import('../../../../../packages/storage/src/repositories/patient-protocol-repository'),
    import('../../../../../packages/storage/src/repositories/followup-destination-repository'),
    import('../../../../../packages/storage/src/repositories/integration-call-repository'),
    import('../../../../../packages/common/src/eligibility'),
    import('../../../../../packages/storage/src/lib/outbound-dial-target'),
    import('../ehr/connection-client'),
    import('../../../../../packages/triage/src/care-loop-state'),
    import('../../../../../packages/triage/src/heather-action-sites'),
    import('../../../../../packages/storage/src/db'),
    import('drizzle-orm'),
  ]);

  return {
    isEnabled: () => flags.isFeatureEnabled('FEATURE_CARE_LOOPS'),
    isCareLoopsOrg: (orgId) => lane.isCareLoopsOrg(orgId),
    isOutreachOnHold: () => hold.isOutreachOnHold(),
    listDue: (now, limit) => careLoopRepository.listDue(now, limit),
    claim: (loop, leaseUntil) => careLoopRepository.claimForWork(loop.id, loop.version, leaseUntil),
    getLoop: (id) => careLoopRepository.getById(id),
    getLoopByEpisodeSpec: (e, s) => careLoopRepository.getByEpisodeSpec(e, s),
    getPatient: (id) => patientRepository.findById(id),
    getPolicies: (orgId) => policies.policiesForOrg(orgId),
    getEhrEncounter: (id) => ehrEncounterRepository.getById(id),
    getConnection: (id) => ehrConnectionRepository.getById(id),
    readEhr: async (connectionId, ref, scope) => {
      const { client } = await connectionClient.getFhirClientForConnection(connectionId, scope);
      return client.read(ref.resourceType as FhirResource['resourceType'], ref.id).catch(() => null);
    },
    dispensesFor: async (connectionId, medicationRequestRef, scope) => {
      const { client } = await connectionClient.getFhirClientForConnection(connectionId, scope);
      const result = await client.search('MedicationDispense', { prescription: medicationRequestRef }).catch(() => null);
      return result?.resources ?? [];
    },
    getRequirement: async (id) => {
      const row = await followupRequirementRepository.getById(id);
      if (!row) return undefined;
      const appointment = row.scheduledAppointmentId ? await scheduledAppointmentRepository.findById(row.scheduledAppointmentId).catch(() => undefined) : undefined;
      return {
        id: row.id,
        status: row.status,
        routedAt: row.routedAt,
        routing: row.routing ?? null,
        coordinatorRequestId: row.coordinatorRequestId,
        appointmentAt: appointment?.confirmedDate ? appointment.confirmedDate.toISOString() : null,
      };
    },
    getCoordinatorRequest: (id) => coordinatorAppointmentRequestRepository.findById(id),
    listActionsForLoop: (loopId) => heatherActionRepository.listByRef('care_loop', loopId),
    getCoverage: (patientId) => patientCoverageRepository.getPrimary(patientId),
    checkEligibility: async (patient, loopId) =>
      eligibility
        .getEligibilityProvider({
          isDemoPatient: async () => dialTarget.isDemoOrganizationId(patient.organizationId),
          readCoverage: async (id) => {
            const c = await patientCoverageRepository.getPrimary(id);
            return c ? { payerClass: c.payerClass, isMedicareAdvantage: c.isMedicareAdvantage } : null;
          },
          audit: (event) => void integrationCallRepository.insert({ vendor: 'stedi', patientId: patient.id, careLoopId: loopId, ...event }).catch(() => undefined),
        })
        .check({ patientId: patient.id }),
    recordCoverageCheck: (id, result) => patientCoverageRepository.recordCheck(id, result),
    getTeachBackBestScore: async (patientId) => {
      // Teach-back v2 (0111): the best post-teach score (reassessment/retention stages).
      const { db, teachBackAttempts } = dbModule;
      const rows = await db
        .select({ score: teachBackAttempts.score, stage: teachBackAttempts.stage })
        .from(teachBackAttempts)
        .where(drizzle.eq(teachBackAttempts.patientId, patientId))
        .catch(() => [] as Array<{ score: number | null; stage: string }>);
      const scores = rows
        .filter((r) => r.stage !== 'baseline')
        .map((r) => r.score)
        .filter((s): s is number => typeof s === 'number');
      return scores.length ? Math.max(...scores) : null;
    },
    findTransportDestination: async (orgId) => {
      const rows = await followupDestinationRepository.listActiveForOrg(orgId).catch(() => []);
      const ride = rows.find((d) => d.phone && (d.specialties ?? []).some((s) => /transport|ride/i.test(s)));
      return ride?.phone ? { label: ride.label, phone: ride.phone } : null;
    },
    createCoordinatorRequest: (data) => coordinatorAppointmentRequestRepository.create(data),
    markRequirementRoutedToOrder: async (requirementId, requestId, routing, at) => {
      await followupRequirementRepository.setRouting(requirementId, routing, at);
      await followupRequirementRepository.attachCoordinatorRequest(requirementId, requestId);
    },
    routeRequirements: async (patientId, now) => {
      const { routeOpenRequirementsForPatient } = await import('../ed-transitions-post-call');
      await routeOpenRequirementsForPatient(patientId, { now });
    },
    findNextTouchpointAt: async (patientId, now) => (await patientProtocolRepository.findNextPendingTouchpointForPatient(patientId, now))?.scheduledAt ?? null,
    addPatientCheckTouchpoint: async (patientId, scheduledAt) => {
      const [protocol] = await patientProtocolRepository.findActiveByPatientId(patientId);
      if (!protocol) return 'no_protocol';
      try {
        await patientProtocolRepository.addTouchpointToProtocol(protocol.id, { channel: 'call', scheduledAt, purpose: 'care_loop_check' });
        return 'added';
      } catch {
        return 'refused'; // daily cap or window — the ask waits for the next contact
      }
    },
    paInquire: async (loop, patient, now, nextCheckAt) => {
      const { inquirePriorAuth } = await import('./prior-auth');
      await inquirePriorAuth(loop, patient, now, {}, { nextCheckAt });
    },
    executeProposals: async (now) => (await import('./proposals')).executeApprovedCareLoopProposals(now),
    writeHandoffTask: async (loop, reason, summary, now) => (await import('../ehr/writer')).createHandoffTaskForLoop({ loop, reason, summary, now }),
    state,
    ledger: sites,
  };
}
