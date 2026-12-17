/**
 * Build the ladder's context for one loop (close the loop, C5.2). READS ONLY —
 * every write the worker makes happens after decideNextLoopStep has chosen a
 * step. Missing data stays missing: the ladder decides what to do about it.
 */
import type { CareLoop, CareLoopStatus, Patient } from '../../../../../packages/storage/src/schema';
import { policyFor } from '../../../../../packages/triage/src/care-loop-policies';
import type { LadderContext } from '../../../../../packages/triage/src/care-loop-ladder';
import type { CareLoopProposalAction } from '../../../../../packages/triage/src/heather-actions';
import type { CareLoopWorkerDeps } from './deps';

export interface LoopWorkContext {
  ctx: LadderContext;
  connectionId: string | null;
  facilityLabel: string | null;
  dischargeAt: string | null;
  appointmentAt: string | null;
  targetVisitPlace: string | null;
  rideLine: { label: string; phone: string } | null;
  proposalActionId: string | null;
}

function qualifiersFor(loop: CareLoop, patient: Patient, encounterClass: string | null): string[] {
  const q: string[] = [];
  if (loop.kind === 'prescription_fill' && (loop.details.fill as { criticalStart?: boolean } | undefined)?.criticalStart) q.push('critical_start');
  if (loop.kind === 'prior_auth' && (loop.details.pa as { expedited?: boolean } | undefined)?.expedited) q.push('expedited');
  if (loop.kind === 'followup_visit') {
    if (patient.conditionRoute === 'hf') q.push('hf');
    else if (encounterClass === 'emergency') q.push('ed');
  }
  return q;
}

export async function buildLoopWorkContext(loop: CareLoop, patient: Patient, deps: CareLoopWorkerDeps): Promise<LoopWorkContext> {
  const policies = await deps.getPolicies(loop.organizationId);
  const encounter = loop.ehrEncounterId ? await deps.getEhrEncounter(loop.ehrEncounterId) : undefined;
  const connection = encounter ? await deps.getConnection(encounter.connectionId) : undefined;
  const ehrAvailable = Boolean(connection && connection.status !== 'paused' && loop.externalRef);

  const requirement = loop.followupRequirementId ? await deps.getRequirement(loop.followupRequirementId) : undefined;
  // The loop's own request, else one routing attached to the requirement.
  const requestId = loop.coordinatorRequestId ?? requirement?.coordinatorRequestId ?? null;
  const coordinator = requestId ? await deps.getCoordinatorRequest(requestId) : undefined;
  const dependency = loop.dependsOnLoopId ? await deps.getLoop(loop.dependsOnLoopId) : undefined;

  const proposals = (await deps.listActionsForLoop(loop.id)).filter((a) => a.approvalRequired);
  const latest = proposals[0];
  const execution = latest?.execution as { action?: CareLoopProposalAction } | null | undefined;
  const proposal = latest && execution?.action
    ? {
        action: execution.action,
        state: (latest.executionRef === 'declined'
          ? 'declined'
          : latest.executedAt
            ? 'executed'
            : latest.approvedAt
              ? 'approved'
              : 'awaiting_approval') as 'awaiting_approval' | 'approved' | 'executed' | 'declined',
      }
    : null;

  let eligibility: LadderContext['eligibility'] = null;
  if (loop.kind === 'coverage_active' || loop.kind === 'transport') {
    const coverage = await deps.getCoverage(loop.patientId);
    const details = (loop.details.coverage ?? {}) as { status?: string; checkedAt?: string };
    const checkedAt = details.checkedAt ?? coverage?.lastCheckedAt?.toISOString();
    if (checkedAt) {
      eligibility = {
        status: (details.status ?? coverage?.lastStatus ?? 'unknown') as 'active' | 'inactive' | 'unavailable' | 'unknown',
        checkedAt,
        ...(typeof (coverage?.benefits as { transportBenefit?: boolean } | undefined)?.transportBenefit === 'boolean'
          ? { transportBenefit: (coverage!.benefits as { transportBenefit: boolean }).transportBenefit }
          : {}),
      };
    }
  }

  let targetVisit: LadderContext['targetVisit'] = null;
  let targetVisitPlace: string | null = null;
  let appointmentAt: string | null = requirement?.appointmentAt ?? null;
  if (loop.kind === 'transport') {
    const forSpec = (loop.details.ride as { forLoopSpecKey?: string } | undefined)?.forLoopSpecKey;
    const visit = forSpec ? await deps.getLoopByEpisodeSpec(loop.episodeKey, forSpec) : undefined;
    const visitRequirement = visit?.followupRequirementId ? await deps.getRequirement(visit.followupRequirementId) : undefined;
    targetVisit = visit ? { appointmentAt: visitRequirement?.appointmentAt ?? null, status: visit.status as CareLoopStatus } : null;
    targetVisitPlace = ((visit?.details.labels as { place?: string } | undefined)?.place) ?? null;
    appointmentAt = visitRequirement?.appointmentAt ?? null;
  }
  const rideLine = loop.kind === 'transport' ? await deps.findTransportDestination(loop.organizationId) : null;

  const counterpartPhone = typeof loop.details.counterpartPhone === 'string' && loop.details.counterpartPhone.trim() ? loop.details.counterpartPhone : null;
  const ctx: LadderContext = {
    policy: policyFor(policies, loop.kind, qualifiersFor(loop, patient, encounter?.encounterClass ?? null)),
    ehrAvailable,
    requirement: requirement
      ? {
          status: requirement.status,
          routed: Boolean(requirement.routedAt),
          schedulingMode: typeof requirement.routing?.schedulingMode === 'string' ? (requirement.routing.schedulingMode as string) : null,
          appointmentAt: requirement.appointmentAt,
          attendanceSource: requirement.status === 'attended' ? 'patient_report' : null,
        }
      : null,
    coordinator: coordinator ? { status: coordinator.status, callKind: coordinator.callKind } : null,
    dependency: dependency ? { kind: dependency.kind, status: dependency.status } : null,
    proposal,
    eligibility,
    targetVisit,
    pcpBookingPending: false,
    canCallCounterpart: loop.kind === 'transport' ? Boolean(rideLine) : Boolean(counterpartPhone),
    teachBackBestScore: loop.kind === 'instructions_understood' ? await deps.getTeachBackBestScore(loop.patientId) : null,
  };

  return {
    ctx,
    connectionId: connection?.id ?? null,
    facilityLabel: encounter?.facilityLabel ?? null,
    dischargeAt: encounter?.dischargedAt ? encounter.dischargedAt.toISOString() : null,
    appointmentAt,
    targetVisitPlace,
    rideLine,
    proposalActionId: latest?.id ?? null,
  };
}
