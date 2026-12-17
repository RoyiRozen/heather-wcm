/**
 * Pure, deterministic ED episode simulation.
 *
 * No database, network, model, wall clock, or randomness is consulted. The
 * archetypes provide fixed fictional inputs; this engine deliberately calls
 * the real pure domain functions used by the product.
 */

import {
  assembleEpisode,
  type EpisodeActionRow,
  type EpisodeInput,
  type EpisodeSummary,
} from './ed-episode';
import {
  ED_EPISODE_ARCHETYPES,
  TEST_ONLY_UNIVERSAL_RED_FLAGS,
  type ArchetypeKey,
  type EdEpisodeArchetype,
  type RequirementStatus,
  type SimulationActionSpec,
} from './ed-episode-archetypes';
import { deriveRequirementsFromDischarge } from './followup-requirements';
import {
  buildGenericEdModuleFromDischarge,
  getEdDiagnosisModule,
  type EdDiagnosisModule,
} from './ed-diagnosis-modules';
import { EXCEPTION_PROPOSED_ACTION_TEMPLATES } from '../../../../packages/triage/src/exceptions';
import { validateHeatherActionInput } from '../../../../packages/triage/src/heather-actions';
import {
  routeFollowup,
  type DestinationKind,
  type RoutingDecision,
} from '../../../../packages/triage/src/followup-routing';
import { resolveCoverageForRouting } from '../../../../packages/triage/src/coverage-status';
import {
  FOLLOWUP_REQUIREMENT_EDGES,
  canTransitionRequirement,
} from '../../../../packages/triage/src/followup-requirement-state';
import {
  computeSameDayDeferral,
  computeScheduledAtForNode,
} from '../../../../packages/storage/src/lib/protocol-graph';
import {
  addLocalDaysAtHour,
  DEFAULT_CALL_WINDOW,
  type CallWindow,
} from '../../../../packages/storage/src/lib/local-time';

/**
 * Every simulated action row is validated by the REAL rules — the pure
 * validator `recordHeatherAction` itself calls — so a row this engine emits
 * could not have been written by the one writer either. The engine does not
 * call `recordHeatherAction`, which would write through its repository.
 */
function validateSimulatedAction(input: EpisodeActionRow): EpisodeActionRow {
  validateHeatherActionInput({
    patientId: input.patientId,
    transcriptId: input.transcriptId,
    kind: input.kind,
    actor: input.actor,
    summary: input.summary,
    ...(input.outcome != null ? { outcome: input.outcome } : {}),
    ...(input.reason != null ? { reason: input.reason } : {}),
    ...(input.proposedAction != null ? { proposedAction: input.proposedAction } : {}),
  });
  return input;
}

export interface SimulationRoutingResult {
  requirementId: string;
  requirementType: string;
  specialty: string | null;
  destinationKind: DestinationKind | null;
  decision: RoutingDecision;
}

export interface EdEpisodeSimulationResult {
  archetype: EdEpisodeArchetype;
  episode: EpisodeSummary;
  ledger: EpisodeSummary['closeOut'];
  narrative: string[];
  actions: EpisodeActionRow[];
  routing: SimulationRoutingResult[];
  scheduling: {
    introAt: string;
    sameDayRequestedAt: string;
    sameDayScheduledAt: string;
    deferral: { from: string; to: string; reason: 'after_window' } | null;
  };
  diagnosisModule: {
    kind: 'keyed' | 'generic';
    key: EdDiagnosisModule['key'];
    label: string;
  };
}

export interface EdEpisodeExpectedCloseOut {
  found: number;
  closedByHeather: number;
  closedWithPatient: number;
  handedOff: number;
  stillOpen: number;
  promises: { made: number; kept: number; open: number };
}

/** Shared by the direct test and CLI so their reconciled expectations cannot drift. */
export const ED_EPISODE_EXPECTED_CLOSE_OUT: Record<
  ArchetypeKey,
  EdEpisodeExpectedCloseOut
> = {
  uti_uninsured: {
    found: 5,
    closedByHeather: 4,
    closedWithPatient: 1,
    handedOff: 0,
    stillOpen: 0,
    promises: { made: 0, kept: 0, open: 0 },
  },
  chest_pain_commercial: {
    found: 5,
    closedByHeather: 3,
    closedWithPatient: 0,
    handedOff: 1,
    stillOpen: 1,
    promises: { made: 1, kept: 1, open: 0 },
  },
  abd_pain_medicaid_transport: {
    found: 4,
    closedByHeather: 2,
    closedWithPatient: 1,
    handedOff: 1,
    stillOpen: 0,
    promises: { made: 1, kept: 1, open: 0 },
  },
};

function eventAt(
  start: Date,
  timeZone: string,
  value: { dayOffset: number; hour: number; minute: number }
): Date {
  return addLocalDaysAtHour(start, value.dayOffset, value.hour, value.minute, timeZone);
}

function requiredEvent(archetype: EdEpisodeArchetype, id: string) {
  const event = archetype.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`ED episode simulation: ${archetype.key} is missing event "${id}"`);
  return event;
}

function diagnosisModuleFor(archetype: EdEpisodeArchetype): EdDiagnosisModule {
  if (archetype.diagnosisModule.kind === 'keyed') {
    return getEdDiagnosisModule(archetype.diagnosisModule.key);
  }
  const module = buildGenericEdModuleFromDischarge(
    archetype.diagnosisModule.context,
    TEST_ONLY_UNIVERSAL_RED_FLAGS
  );
  if (!module) {
    throw new Error(`ED episode simulation: generic module was not built for ${archetype.key}`);
  }
  return module;
}

function actionReference(
  spec: SimulationActionSpec,
  context: {
    requirementId: string;
    coverageId: string;
    escalationId?: string;
    routing: SimulationRoutingResult;
    pendingIds: Map<string, string>;
  }
): { refType?: string; refId?: string } {
  if (spec.ref === 'requirement') {
    return { refType: 'followup_requirement', refId: context.requirementId };
  }
  if (spec.ref === 'coverage') {
    return { refType: 'coverage_observation', refId: context.coverageId };
  }
  if (spec.ref === 'escalation') {
    return { refType: 'escalation', refId: context.escalationId };
  }
  if (spec.ref === 'routing_primary') {
    return {
      refType: 'followup_destination',
      refId: context.routing.decision.destinationId ?? context.routing.decision.action,
    };
  }
  if (spec.ref === 'routing_transport') {
    const transport = context.routing.decision.secondary?.find(
      (candidate) => candidate.kind === 'community_resource'
    );
    return { refType: 'followup_destination', refId: transport?.destinationId };
  }
  const pendingKey = spec.ref.slice('pending:'.length);
  return { refType: 'pending_item', refId: context.pendingIds.get(pendingKey) };
}

function assertTransition(from: RequirementStatus, to: RequirementStatus): void {
  if (!canTransitionRequirement(from, to)) {
    throw new Error(
      `ED episode simulation: illegal follow-up requirement edge ${from} → ${to}; allowed: ${FOLLOWUP_REQUIREMENT_EDGES[from].join(', ')}`
    );
  }
}

function assertSameInstant(label: string, expected: Date, actual: Date): void {
  if (expected.getTime() !== actual.getTime()) {
    throw new Error(
      `ED episode simulation: ${label} mismatch; scripted ${expected.toISOString()}, computed ${actual.toISOString()}`
    );
  }
}

export function listEdEpisodeArchetypes(): Array<{ key: ArchetypeKey; label: string }> {
  return (Object.keys(ED_EPISODE_ARCHETYPES) as ArchetypeKey[]).map((key) => ({
    key,
    label: ED_EPISODE_ARCHETYPES[key].label,
  }));
}

export function runEdEpisodeSimulation(
  archetypeKey: ArchetypeKey
): EdEpisodeSimulationResult {
  const archetype = ED_EPISODE_ARCHETYPES[archetypeKey];
  if (!archetype) {
    throw new Error(`Unknown ED episode archetype: ${String(archetypeKey)}`);
  }

  const start = new Date(archetype.enrollmentInstant);
  if (!Number.isFinite(start.getTime())) {
    throw new Error(`ED episode simulation: invalid enrollment instant for ${archetype.key}`);
  }
  const window: CallWindow = { ...DEFAULT_CALL_WINDOW, timeZone: archetype.patient.timeZone };
  const introAt = computeScheduledAtForNode(
    start,
    { dayOffset: 0, minuteOffset: 3, timeOfDay: 'immediate' },
    { timeZone: archetype.patient.timeZone, callWindow: window }
  );
  const sameDayRequestedAt = new Date(
    start.getTime() + archetype.sameDayCallMinuteOffset * 60_000
  );
  const sameDayScheduledAt = computeScheduledAtForNode(
    start,
    { dayOffset: 0, minuteOffset: archetype.sameDayCallMinuteOffset, timeOfDay: 'same_day' },
    { timeZone: archetype.patient.timeZone, callWindow: window }
  );
  const sameDayDeferral = computeSameDayDeferral(
    start,
    archetype.sameDayCallMinuteOffset,
    window
  );

  const introEvent = requiredEvent(archetype, 'intro');
  const sameDayEvent =
    archetype.events.find((event) => event.id === 'same-day') ??
    requiredEvent(archetype, 'deferred-call');
  assertSameInstant(
    `${archetype.key} intro`,
    eventAt(start, archetype.patient.timeZone, introEvent),
    introAt
  );
  assertSameInstant(
    `${archetype.key} same-day call`,
    eventAt(start, archetype.patient.timeZone, sameDayEvent),
    sameDayScheduledAt
  );

  const derived = deriveRequirementsFromDischarge(archetype.discharge, archetype.dischargeDate);
  if (derived.length !== 1) {
    throw new Error(
      `ED episode simulation: expected one derived requirement for ${archetype.key}, got ${derived.length}`
    );
  }

  const patientId = `sim-${archetype.key}-patient`;
  const coverageId = `sim-${archetype.key}-coverage-001`;
  const coverage = resolveCoverageForRouting(
    { payer: archetype.patient.payerRecord },
    {
      payerClass: archetype.patient.payerSaid,
      source: 'patient_call',
      matchesRecord: archetype.patient.coverageMatchesRecord,
    },
    archetype.patient.payerRecord ? { status: 'active' } : null
  );

  const requirementIds = derived.map(
    (_, index) => `sim-${archetype.key}-req-${String(index + 1).padStart(3, '0')}`
  );
  const routing: SimulationRoutingResult[] = derived.map((requirement, index) => {
    const decision = routeFollowup({
      requirement: {
        type: requirement.requirementType,
        specialty: requirement.specialty,
        dueBy: requirement.dueBy ? new Date(`${requirement.dueBy}T12:00:00.000Z`) : null,
      },
      coverage,
      destinations: archetype.destinations,
      sdohFlags: archetype.sdohFlags,
      hasMedicationsToStart: archetype.hasMedicationsToStart,
      now: new Date(start.getTime()),
    });
    const destination = archetype.destinations.find(
      (candidate) => candidate.id === decision.destinationId
    );
    return {
      requirementId: requirementIds[index],
      requirementType: requirement.requirementType,
      specialty: requirement.specialty,
      destinationKind: destination?.kind ?? null,
      decision,
    };
  });

  const requirementRows: EpisodeInput['requirements'] = derived.map((requirement, index) => ({
    id: requirementIds[index],
    patientId,
    requirementType: requirement.requirementType,
    specialty: requirement.specialty,
    status: 'unbooked',
    bookedBy: null,
    scheduledAppointmentId: null,
    dueBy: requirement.dueBy,
    routingAction: routing[index].decision.action,
    createdAt: sameDayScheduledAt,
    statusChangedAt: sameDayScheduledAt,
  }));

  const pendingIds = new Map<string, string>();
  const pendingItems: EpisodeInput['pendingItems'] = [];
  const escalations: EpisodeInput['escalations'] = [];
  const teachBackRollup: EpisodeInput['teachBackRollup'] = [];
  const appointmentFollowups = new Map<string, EpisodeInput['appointmentFollowups'][number]>();
  const actions: EpisodeActionRow[] = [];
  let actionCounter = 0;
  let teachBackCounter = 0;

  for (const event of archetype.events) {
    const at = eventAt(start, archetype.patient.timeZone, event);

    for (const pending of event.pendingItems ?? []) {
      const id = `sim-${archetype.key}-pending-${pending.key}`;
      pendingIds.set(pending.key, id);
      pendingItems.push({
        id,
        patientId,
        itemType: pending.itemType,
        createdAt: at,
        status: pending.status,
        resolutionOwner: pending.resolutionOwner,
        requiresPatientAction: pending.requiresPatientAction,
        resolvedAt: pending.resolvedAt
          ? eventAt(start, archetype.patient.timeZone, pending.resolvedAt)
          : null,
        verifiedAt: pending.verifiedAt
          ? eventAt(start, archetype.patient.timeZone, pending.verifiedAt)
          : null,
      });
    }

    let escalationId: string | undefined;
    if (event.escalation) {
      escalationId = `sim-${archetype.key}-esc-${event.id}`;
      escalations.push({
        id: escalationId,
        patientId,
        promptType: event.escalation.promptType,
        level: event.escalation.level,
        createdAt: at,
        verificationState: event.escalation.verificationState,
        reviewedAt: event.escalation.reviewedAt
          ? eventAt(start, archetype.patient.timeZone, event.escalation.reviewedAt)
          : null,
        dispositionConfirmedVia: event.escalation.dispositionConfirmedVia,
        reviewedByRole: event.escalation.reviewedByRole,
      });
    }

    if (event.requirementTransition) {
      for (const requirement of requirementRows) {
        const from = requirement.status as RequirementStatus;
        const to = event.requirementTransition.to;
        assertTransition(from, to);
        requirement.status = to;
        requirement.statusChangedAt = at;
        if (event.requirementTransition.bookedBy) {
          requirement.bookedBy = event.requirementTransition.bookedBy;
        }
        if (event.requirementTransition.scheduledAppointmentId) {
          requirement.scheduledAppointmentId =
            event.requirementTransition.scheduledAppointmentId;
        }

        const appointmentId = event.requirementTransition.scheduledAppointmentId;
        if (appointmentId && event.requirementTransition.appointmentState) {
          const appointmentAt = event.requirementTransition.appointmentAt
            ? eventAt(start, archetype.patient.timeZone, event.requirementTransition.appointmentAt)
            : at;
          appointmentFollowups.set(appointmentId, {
            id: appointmentId,
            state: event.requirementTransition.appointmentState,
            attendedAt:
              event.requirementTransition.appointmentState === 'attended' ? appointmentAt : null,
          });
        }
      }
    }

    for (const result of event.teachBack ?? []) {
      teachBackCounter += 1;
      teachBackRollup.push({
        id: `sim-${archetype.key}-teach-${String(teachBackCounter).padStart(3, '0')}`,
        patientId,
        itemKey: result.key,
        outcome: result.outcome,
        reTaught: result.reTaught,
        required: result.required,
        createdAt: new Date(at.getTime() + teachBackCounter * 1_000),
      });
    }

    for (const spec of event.actions ?? []) {
      actionCounter += 1;
      const reference = actionReference(spec, {
        requirementId: requirementIds[0],
        coverageId,
        escalationId,
        routing: routing[0],
        pendingIds,
      });
      const reason = spec.kind === 'handoff' ? spec.reason : undefined;
      const proposedAction =
        spec.kind === 'handoff' && reason
          ? EXCEPTION_PROPOSED_ACTION_TEMPLATES[reason]({
              requirement: derived[0].windowLabel ?? derived[0].requirementType,
              specialty: derived[0].specialty ?? undefined,
              ...spec.templateVars,
            })
          : undefined;
      const action: EpisodeActionRow = {
        id: `sim-${archetype.key}-act-${String(actionCounter).padStart(3, '0')}`,
        patientId,
        at,
        kind: spec.kind,
        actor: spec.actor,
        summary: spec.summary,
        outcome: spec.outcome,
        ...reference,
        ...(reason ? { reason, proposedAction } : {}),
        ...(spec.promisedToPatientAt
          ? {
              promisedToPatientAt: eventAt(
                start,
                archetype.patient.timeZone,
                spec.promisedToPatientAt
              ),
            }
          : {}),
        ...(spec.promiseKeptAt
          ? {
              promiseKeptAt: eventAt(
                start,
                archetype.patient.timeZone,
                spec.promiseKeptAt
              ),
            }
          : {}),
      };
      actions.push(validateSimulatedAction(action));
    }
  }

  const scheduledTouchpoints: EpisodeInput['scheduledTouchpoints'] = archetype.events
    .filter((event) => event.touchpoint)
    .map((event) => {
      const scheduledFor =
        event.id === 'intro'
          ? introAt
          : event.id === 'same-day' || event.id === 'deferred-call'
            ? sameDayScheduledAt
            : eventAt(start, archetype.patient.timeZone, event);
      return {
        id: `sim-${archetype.key}-touch-${event.id}`,
        purpose: event.touchpoint!.purpose,
        channel: event.touchpoint!.channel,
        scheduledFor,
        status: event.touchpoint!.status,
        definitionSnapshot:
          (event.id === 'same-day' || event.id === 'deferred-call') && sameDayDeferral
            ? { reason: sameDayDeferral.reason }
            : null,
        transcriptId:
          event.touchpoint!.channel === 'call'
            ? `sim-${archetype.key}-transcript-${event.id}`
            : null,
      };
    });

  const callRecords: EpisodeInput['callRecords'] = scheduledTouchpoints
    .filter((touchpoint) => touchpoint.channel === 'call')
    .map((touchpoint, index) => ({
      id: `sim-${archetype.key}-call-${String(index + 1).padStart(3, '0')}`,
      scheduledTouchpointId: touchpoint.id,
      startedAt: touchpoint.scheduledFor,
      outcome: touchpoint.status,
      transcriptId: touchpoint.transcriptId,
    }));

  const module = diagnosisModuleFor(archetype);
  const now = addLocalDaysAtHour(start, 7, 23, 59, archetype.patient.timeZone);
  const episode = assembleEpisode({
    protocol: { presetKey: module.key, startDate: start },
    patient: {
      initials: archetype.patient.initials,
      shortId: archetype.patient.shortId,
      timeZone: archetype.patient.timeZone,
      language: archetype.patient.language,
      payer: coverage.payerClass,
    },
    scheduledTouchpoints,
    callRecords,
    heatherActions: actions,
    escalations,
    pendingItems,
    requirements: requirementRows,
    coverageObservations: [
      {
        id: coverageId,
        patientId,
        source: 'patient_call',
        payerClass: coverage.payerClass,
        matchesRecord: archetype.patient.coverageMatchesRecord,
        recordedAt: sameDayScheduledAt,
      },
    ],
    teachBackRollup,
    appointmentFollowups: [...appointmentFollowups.values()],
    now,
  });

  return {
    archetype,
    episode,
    ledger: episode.closeOut,
    narrative: archetype.events.map((event) => event.narrative),
    actions,
    routing,
    scheduling: {
      introAt: introAt.toISOString(),
      sameDayRequestedAt: sameDayRequestedAt.toISOString(),
      sameDayScheduledAt: sameDayScheduledAt.toISOString(),
      deferral: sameDayDeferral
        ? {
            from: sameDayDeferral.from.toISOString(),
            to: sameDayDeferral.to.toISOString(),
            reason: sameDayDeferral.reason,
          }
        : null,
    },
    diagnosisModule: {
      kind: archetype.diagnosisModule.kind,
      key: module.key,
      label:
        archetype.patient.language === 'Spanish' ? module.label.es : module.label.en,
    },
  };
}
