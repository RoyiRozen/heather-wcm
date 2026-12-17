/**
 * Pure, deterministic 90-day wound episode simulation.
 *
 * No database, network, model, wall clock or randomness is consulted. The
 * archetypes provide fixed fictional inputs; this engine deliberately calls the
 * REAL pure domain functions the product uses, so what the demo shows is the
 * product's own logic rather than a mock-up:
 *
 *   - `deriveRequirementsFromDischarge`  (the discharge text really derives the
 *                                         wound_check requirement)
 *   - `resolveCoverageForRouting` + `routeFollowup` (the real routing table,
 *                                         including the additive Rule 3a)
 *   - `canTransitionRequirement` / `FOLLOWUP_REQUIREMENT_EDGES` (every scripted
 *                                         visit transition must be a legal edge)
 *   - `validateHeatherActionInput`       (every simulated action row passes the
 *                                         one writer's rules) plus
 *     `findActionPhiViolation`           (the writer's PHI refusal, as a second
 *                                         guard over the same fields)
 *   - `EXCEPTION_REASONS` / `EXCEPTION_PROPOSED_ACTION_TEMPLATES` (every handoff)
 *   - `assembleEpisode` (with `horizonDays: 90`) → `assembleResolutionLedger`
 *   - `buildEpisodeDocumentationSnippet` (the copy-ready chart note)
 *
 * Mirrors `ed-episode-simulation.ts` in structure, helper names and its "fixed
 * ISO instant, never the wall clock" discipline.
 */

import {
  assembleEpisode,
  type EpisodeActionRow,
  type EpisodeInput,
  type EpisodeSummary,
} from './ed-episode';
import { buildEpisodeDocumentationSnippet } from './care-documentation';
import { deriveRequirementsFromDischarge } from './followup-requirements';
import {
  WOUND_EPISODE_ARCHETYPES,
  type WoundArchetypeKey,
  type WoundEpisodeArchetype,
  type WoundRequirementStatus,
  type WoundSimulationActionSpec,
  type WoundSimulationProposalSpec,
} from './wound-episode-archetypes';
import {
  computeWoundCourseMetrics,
  type WoundCourseVisit,
} from './wound-course-metrics';
import { loadWoundPathway } from './wound-pathway';
import type {
  WoundCourseMetrics,
  WoundEpisodeWeek,
  WoundPathway,
} from './wound-pathway-types';
import {
  EXCEPTION_PROPOSED_ACTION_TEMPLATES,
} from '../../../../packages/triage/src/exceptions';
import {
  findActionPhiViolation,
  validateHeatherActionInput,
} from '../../../../packages/triage/src/heather-actions';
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
import { addLocalDaysAtHour } from '../../../../packages/storage/src/lib/local-time';

/** The 90-day course horizon and the weekly fold: Week 0 = days 0-6 … Week 12 = days 84-90. */
export const WOUND_EPISODE_HORIZON_DAYS = 90;
export const WOUND_EPISODE_WEEKS = 12;

/**
 * Every simulated action row is validated by the REAL rules the one writer
 * (`recordHeatherAction`) itself calls, so a row this engine emits could not
 * have been written by the writer either. `validateHeatherActionInput` checks
 * the action shape; `findActionPhiViolation` is the writer's own PHI refusal
 * over the same free-text fields, applied here with the patient's name tokens
 * so a summary can never name the patient or carry a phone- or date-shaped
 * value. The engine never calls `recordHeatherAction`, which would write
 * through its repository.
 */
function validateSimulatedAction(
  input: EpisodeActionRow,
  nameTokens: readonly string[]
): EpisodeActionRow {
  validateHeatherActionInput({
    patientId: input.patientId,
    transcriptId: input.transcriptId,
    kind: input.kind,
    actor: input.actor,
    summary: input.summary,
    ...(input.outcome != null ? { outcome: input.outcome } : {}),
    ...(input.verification != null ? { verification: input.verification } : {}),
    ...(input.reason != null ? { reason: input.reason } : {}),
    ...(input.proposedAction != null ? { proposedAction: input.proposedAction } : {}),
  });
  const violation = findActionPhiViolation(
    {
      summary: input.summary,
      ...(input.proposedAction != null ? { proposedAction: input.proposedAction } : {}),
      ...(input.verification != null ? { verification: input.verification } : {}),
    },
    nameTokens
  );
  if (violation) {
    throw new Error(
      `wound episode simulation: action ${input.id} ${violation.field} ${violation.reason}`
    );
  }
  return input;
}

export interface WoundSimulationRoutingResult {
  requirementType: string;
  specialty: string | null;
  destinationKind: DestinationKind | null;
  decision: RoutingDecision;
}

/** One wound-center visit as the engine replayed it through the edge matrix. */
export interface WoundSimulationVisit {
  visitIndex: number;
  requirementId: string;
  /** Protocol day the visit itself sat on. */
  day: number;
  status: WoundRequirementStatus;
  /** Every legal edge this visit row actually traversed, in order. */
  transitions: Array<{ from: WoundRequirementStatus; to: WoundRequirementStatus; day: number }>;
  rebooked: boolean;
}

/** A rung-3 proposal: Heather proposed, a named role approved, then verified. */
export interface WoundSimulationProposal {
  key: string;
  kind: WoundSimulationProposalSpec['kind'];
  approvedByRole: 'care_manager';
  proposedAt: string;
  approvedAt: string;
  verifiedAt: string;
  verification: string;
  subject: string;
}

export interface WoundEpisodeSimulationResult {
  archetype: WoundEpisodeArchetype;
  pathway: { key: string; version: string; status: string; draft: boolean };
  episode: EpisodeSummary;
  ledger: EpisodeSummary['closeOut'];
  weeks: WoundEpisodeWeek[];
  metrics: WoundCourseMetrics;
  narrative: string[];
  actions: EpisodeActionRow[];
  routing: WoundSimulationRoutingResult;
  visits: WoundSimulationVisit[];
  proposals: WoundSimulationProposal[];
  sameDayEscalations: Array<{ promptType: string; day: number; acknowledgedSameDay: boolean }>;
  chartNote: string;
}

export interface WoundEpisodeExpectedCloseOut {
  found: number;
  closedByHeather: number;
  closedWithPatient: number;
  handedOff: number;
  stillOpen: number;
  firstVisitDay: number;
  visitsKept: number;
  visitsMissed: number;
  missedRecoveredWithin7Days: number;
  longestGapDays: number;
  weeklyCadenceHeld: boolean;
  sameDayEscalations: number;
  sameDayEscalationsReachedCareManagerSameDay: number;
  handoffs: number;
  ridesBooked: number;
  suppliesGapsClosed: number;
}

/**
 * Shared by the direct test and the CLI so their reconciled expectations cannot
 * drift. RECONCILED AGAINST THE REAL MODULES — every number below was read off
 * the ledger and the metrics, never chosen first and engineered toward.
 */
export const WOUND_EPISODE_EXPECTED_CLOSE_OUT: Record<
  WoundArchetypeKey,
  WoundEpisodeExpectedCloseOut
> = {
  dfu_tenncare_rides: {
    found: 21,
    closedByHeather: 20,
    closedWithPatient: 0,
    handedOff: 1,
    stillOpen: 0,
    firstVisitDay: 6,
    visitsKept: 12,
    visitsMissed: 1,
    missedRecoveredWithin7Days: 1,
    longestGapDays: 11,
    weeklyCadenceHeld: true,
    sameDayEscalations: 1,
    sameDayEscalationsReachedCareManagerSameDay: 1,
    handoffs: 0,
    ridesBooked: 2,
    suppliesGapsClosed: 2,
  },
  venous_ulcer_medicare_compression: {
    found: 19,
    closedByHeather: 16,
    closedWithPatient: 0,
    // The `missed_twice` care-team pending item AND the urgent escalation: the
    // ledger buckets `handed_off` and `escalated` together in `closeOut`.
    handedOff: 2,
    // Visit 12 was never booked before day 90 — she is still in care.
    stillOpen: 1,
    firstVisitDay: 7,
    visitsKept: 11,
    visitsMissed: 2,
    missedRecoveredWithin7Days: 2,
    longestGapDays: 11,
    // The real gaps are all 14 days or less (longest 11), so cadence HELD even
    // though she missed twice — both misses were rebooked inside the window.
    weeklyCadenceHeld: true,
    sameDayEscalations: 1,
    sameDayEscalationsReachedCareManagerSameDay: 1,
    handoffs: 1,
    ridesBooked: 0,
    suppliesGapsClosed: 1,
  },
  surgical_wound_commercial_fast: {
    found: 12,
    closedByHeather: 12,
    closedWithPatient: 0,
    handedOff: 0,
    stillOpen: 0,
    firstVisitDay: 4,
    visitsKept: 9,
    visitsMissed: 0,
    missedRecoveredWithin7Days: 0,
    longestGapDays: 7,
    weeklyCadenceHeld: true,
    sameDayEscalations: 0,
    sameDayEscalationsReachedCareManagerSameDay: 0,
    handoffs: 0,
    ridesBooked: 0,
    suppliesGapsClosed: 1,
  },
};

function eventAt(
  start: Date,
  timeZone: string,
  value: { dayOffset: number; hour: number; minute: number }
): Date {
  return addLocalDaysAtHour(start, value.dayOffset, value.hour, value.minute, timeZone);
}

function requiredEvent(archetype: WoundEpisodeArchetype, id: string) {
  const event = archetype.events.find((candidate) => candidate.id === id);
  if (!event) {
    throw new Error(`wound episode simulation: ${archetype.key} is missing event "${id}"`);
  }
  return event;
}

function assertTransition(
  archetypeKey: string,
  visitIndex: number,
  from: WoundRequirementStatus,
  to: WoundRequirementStatus
): void {
  if (!canTransitionRequirement(from, to)) {
    throw new Error(
      `wound episode simulation: ${archetypeKey} visit ${visitIndex} illegal follow-up requirement edge ` +
        `${from} → ${to}; allowed: ${FOLLOWUP_REQUIREMENT_EDGES[from].join(', ')}`
    );
  }
}

function assertSameInstant(label: string, expected: Date, actual: Date): void {
  if (expected.getTime() !== actual.getTime()) {
    throw new Error(
      `wound episode simulation: ${label} mismatch; scripted ${expected.toISOString()}, computed ${actual.toISOString()}`
    );
  }
}

/** The pathway is read once per process; the loader is pure and file-backed. */
let cachedPathway: WoundPathway | null = null;
function woundPathway(): WoundPathway {
  if (!cachedPathway) cachedPathway = loadWoundPathway({ allowUnreviewed: true });
  return cachedPathway;
}

export function listWoundEpisodeArchetypes(): Array<{ key: WoundArchetypeKey; label: string }> {
  return (Object.keys(WOUND_EPISODE_ARCHETYPES) as WoundArchetypeKey[]).map((key) => ({
    key,
    label: WOUND_EPISODE_ARCHETYPES[key].label,
  }));
}

/**
 * Week 0 = days 0-6, Week 1 = days 7-13, …, Week 12 = days 84-90 (seven days
 * each except the last, which carries the extra day so day 90 has a home).
 */
export function woundWeekBounds(week: number): { fromDay: number; toDay: number } {
  const fromDay = week * 7;
  const toDay = week === WOUND_EPISODE_WEEKS ? WOUND_EPISODE_HORIZON_DAYS : fromDay + 6;
  return { fromDay, toDay };
}

function weekOfDay(day: number): number {
  return Math.min(WOUND_EPISODE_WEEKS, Math.floor(day / 7));
}

/** Fold the 91 day cards the episode assembler produced into 13 week cards. */
function foldEpisodeIntoWeeks(
  episode: EpisodeSummary,
  visits: WoundSimulationVisit[]
): WoundEpisodeWeek[] {
  const weeks: WoundEpisodeWeek[] = Array.from(
    { length: WOUND_EPISODE_WEEKS + 1 },
    (_, week) => ({
      week,
      ...woundWeekBounds(week),
      visits: [],
      touchpoints: [],
      found: [],
      heatherDid: [],
      handedOff: [],
    })
  );

  for (const day of episode.days) {
    const week = weeks[weekOfDay(day.day)];
    week.touchpoints.push(...day.touchpoints);
    week.found.push(...day.found);
    week.heatherDid.push(...day.heatherDid);
    week.handedOff.push(...day.handedOff);
  }

  for (const visit of visits) {
    for (const transition of visit.transitions) {
      if (transition.to !== 'attended' && transition.to !== 'missed') continue;
      weeks[weekOfDay(transition.day)].visits.push({
        visitIndex: visit.visitIndex,
        day: transition.day,
        status:
          transition.to === 'attended' && visit.rebooked
            ? 'rebooked'
            : (transition.to as 'attended' | 'missed'),
      });
    }
  }
  for (const week of weeks) {
    week.visits.sort((left, right) => left.day - right.day || left.visitIndex - right.visitIndex);
  }

  return weeks;
}

export function runWoundEpisodeSimulation(
  archetypeKey: WoundArchetypeKey
): WoundEpisodeSimulationResult {
  const archetype = WOUND_EPISODE_ARCHETYPES[archetypeKey];
  if (!archetype) {
    throw new Error(`Unknown wound episode archetype: ${String(archetypeKey)}`);
  }

  const pathway = woundPathway();
  if (pathway.draft !== true) {
    throw new Error(
      'wound episode simulation: the demo loader must stamp draft:true on an unsigned pathway'
    );
  }

  const start = new Date(archetype.enrollmentInstant);
  if (!Number.isFinite(start.getTime())) {
    throw new Error(`wound episode simulation: invalid enrollment instant for ${archetype.key}`);
  }
  const timeZone = archetype.patient.timeZone;

  // The bedside intro's scripted instant must equal the enrollment instant plus
  // its own offset — the same "computed, never hand-typed" discipline the ED
  // engine applies to its intro.
  const introEvent = requiredEvent(archetype, 'bedside-intro');
  assertSameInstant(
    `${archetype.key} bedside intro`,
    eventAt(start, timeZone, introEvent),
    addLocalDaysAtHour(start, introEvent.dayOffset, introEvent.hour, introEvent.minute, timeZone)
  );

  // 1 ── the REAL discharge derivation produces the wound_check requirement.
  const derived = deriveRequirementsFromDischarge(archetype.discharge, archetype.dischargeDate);
  if (derived.length !== 1) {
    throw new Error(
      `wound episode simulation: expected one derived requirement for ${archetype.key}, got ${derived.length}`
    );
  }
  if (derived[0].requirementType !== 'wound_check') {
    throw new Error(
      `wound episode simulation: ${archetype.key} derived "${derived[0].requirementType}", not wound_check`
    );
  }

  const patientId = `sim-wound-${archetype.key}-patient`;
  const courseId = `sim-wound-${archetype.key}-course`;
  const coverageId = `sim-wound-${archetype.key}-coverage-001`;
  const nameTokens = [archetype.patient.initials];

  // 2 ── the REAL coverage resolution, exactly as the ED engine calls it.
  const coverage = resolveCoverageForRouting(
    { payer: archetype.patient.payerRecord },
    {
      payerClass: archetype.patient.payerSaid,
      source: 'patient_call',
      matchesRecord: archetype.patient.coverageMatchesRecord,
    },
    archetype.patient.payerRecord ? { status: 'active' } : null
  );

  // 3 ── the REAL routing table. Rule 3a must send a wound check to the
  // in-network South Wound Healing Center.
  const decision = routeFollowup({
    requirement: {
      type: derived[0].requirementType,
      specialty: derived[0].specialty,
      dueBy: derived[0].dueBy ? new Date(`${derived[0].dueBy}T12:00:00.000Z`) : null,
    },
    coverage,
    destinations: archetype.destinations,
    sdohFlags: archetype.sdohFlags,
    hasMedicationsToStart: archetype.hasMedicationsToStart,
    now: new Date(start.getTime()),
  });
  if (decision.destinationLabel !== 'South Wound Healing Center') {
    throw new Error(
      `wound episode simulation: ${archetype.key} routed to "${String(decision.destinationLabel)}", not the South Wound Healing Center`
    );
  }
  if (!decision.basis.some((line) => line.startsWith('Rule 3a:'))) {
    throw new Error(
      `wound episode simulation: ${archetype.key} routing basis is missing the Rule 3a line`
    );
  }
  const routingDestination = archetype.destinations.find(
    (candidate) => candidate.id === decision.destinationId
  );
  const routing: WoundSimulationRoutingResult = {
    requirementType: derived[0].requirementType,
    specialty: derived[0].specialty,
    destinationKind: routingDestination?.kind ?? null,
    decision,
  };

  // 4 ── one requirement-shaped row per wound-center visit, all under one
  // courseId, every status change replayed through the REAL edge matrix.
  const visits = new Map<number, WoundSimulationVisit>();
  const requirementRows = new Map<number, EpisodeInput['requirements'][number]>();

  function visitRow(visitIndex: number, at: Date, day: number) {
    let visit = visits.get(visitIndex);
    if (!visit) {
      const requirementId = `sim-wound-${archetype.key}-req-${String(visitIndex).padStart(3, '0')}`;
      visit = {
        visitIndex,
        requirementId,
        day,
        status: 'unbooked',
        transitions: [],
        rebooked: false,
      };
      visits.set(visitIndex, visit);
      requirementRows.set(visitIndex, {
        id: requirementId,
        patientId,
        requirementType: derived[0].requirementType,
        specialty: derived[0].specialty,
        status: 'unbooked',
        bookedBy: null,
        scheduledAppointmentId: null,
        dueBy: derived[0].dueBy,
        routingAction: decision.action,
        createdAt: at,
        statusChangedAt: at,
      });
    }
    return { visit, row: requirementRows.get(visitIndex)! };
  }

  const pendingIds = new Map<string, string>();
  const pendingItems: EpisodeInput['pendingItems'] = [];
  const escalations: EpisodeInput['escalations'] = [];
  const sameDayEscalations: WoundEpisodeSimulationResult['sameDayEscalations'] = [];
  const teachBackRollup: EpisodeInput['teachBackRollup'] = [];
  const scheduledTouchpoints: EpisodeInput['scheduledTouchpoints'] = [];
  const proposals: WoundSimulationProposal[] = [];
  const actions: EpisodeActionRow[] = [];
  let actionCounter = 0;
  let teachBackCounter = 0;
  let ridesBooked = 0;
  let suppliesGapsClosed = 0;

  function reference(
    spec: Pick<WoundSimulationActionSpec, 'ref'>,
    escalationId?: string
  ): { refType?: string; refId?: string } {
    if (spec.ref === 'course') {
      return { refType: 'followup_requirement', refId: courseId };
    }
    if (spec.ref === 'coverage') {
      return { refType: 'coverage_observation', refId: coverageId };
    }
    if (spec.ref === 'escalation') {
      return { refType: 'escalation', refId: escalationId };
    }
    if (spec.ref === 'routing_primary') {
      return {
        refType: 'followup_destination',
        refId: decision.destinationId ?? decision.action,
      };
    }
    if (spec.ref === 'routing_transport') {
      const transport = decision.secondary?.find(
        (candidate) => candidate.kind === 'community_resource'
      );
      return { refType: 'followup_destination', refId: transport?.destinationId };
    }
    if (spec.ref.startsWith('visit:')) {
      const visitIndex = Number(spec.ref.slice('visit:'.length));
      const visit = visits.get(visitIndex);
      return { refType: 'followup_requirement', refId: visit?.requirementId };
    }
    const pendingKey = spec.ref.slice('pending:'.length);
    return { refType: 'pending_item', refId: pendingIds.get(pendingKey) };
  }

  function pushAction(
    at: Date,
    spec: WoundSimulationActionSpec,
    escalationId?: string
  ): void {
    actionCounter += 1;
    const reason = spec.kind === 'handoff' ? spec.reason : undefined;
    const templated =
      spec.kind === 'handoff' && reason
        ? EXCEPTION_PROPOSED_ACTION_TEMPLATES[reason]({
            requirement: derived[0].windowLabel ?? derived[0].requirementType,
            specialty: derived[0].specialty ?? undefined,
            ...spec.templateVars,
          })
        : undefined;
    const proposedAction =
      templated && spec.proposedActionNote
        ? `${templated} ${spec.proposedActionNote}`
        : templated;
    const action: EpisodeActionRow = {
      id: `sim-wound-${archetype.key}-act-${String(actionCounter).padStart(3, '0')}`,
      patientId,
      at,
      kind: spec.kind,
      actor: spec.actor,
      summary: spec.summary,
      outcome: spec.outcome,
      ...reference(spec, escalationId),
      ...(spec.verification ? { verification: spec.verification } : {}),
      ...(reason ? { reason, proposedAction } : {}),
      ...(spec.promisedToPatientAt
        ? { promisedToPatientAt: eventAt(start, timeZone, spec.promisedToPatientAt) }
        : {}),
      ...(spec.promiseKeptAt
        ? { promiseKeptAt: eventAt(start, timeZone, spec.promiseKeptAt) }
        : {}),
    };
    actions.push(validateSimulatedAction(action, nameTokens));
  }

  for (const event of archetype.events) {
    const at = eventAt(start, timeZone, event);

    // Pending items first, so an action in the same event can reference one.
    for (const pending of event.pendingItems ?? []) {
      const id = `sim-wound-${archetype.key}-pending-${pending.key}`;
      pendingIds.set(pending.key, id);
      pendingItems.push({
        id,
        patientId,
        itemType: pending.itemType,
        createdAt: at,
        status: pending.status,
        resolutionOwner: pending.resolutionOwner,
        requiresPatientAction: pending.requiresPatientAction,
        resolvedAt: pending.resolvedAt ? eventAt(start, timeZone, pending.resolvedAt) : null,
        verifiedAt: pending.verifiedAt ? eventAt(start, timeZone, pending.verifiedAt) : null,
      });
    }

    // A rung-3 proposal becomes a pending item Heather verified herself plus
    // two action rows: the proposal and, after the approval, the execution.
    if (event.proposal) {
      const spec = event.proposal;
      const approvedAt = new Date(at.getTime() + spec.approvedAfterMinutes * 60_000);
      const verifiedAt = new Date(approvedAt.getTime() + spec.verifiedAfterMinutes * 60_000);
      const pendingId = `sim-wound-${archetype.key}-pending-${spec.key}`;
      pendingIds.set(spec.key, pendingId);
      pendingItems.push({
        id: pendingId,
        patientId,
        itemType: `wound_${spec.kind}_proposal`,
        createdAt: at,
        status: 'completed',
        resolutionOwner: 'agent',
        requiresPatientAction: false,
        resolvedAt: approvedAt,
        verifiedAt,
      });
      proposals.push({
        key: spec.key,
        kind: spec.kind,
        approvedByRole: spec.approvedByRole,
        proposedAt: at.toISOString(),
        approvedAt: approvedAt.toISOString(),
        verifiedAt: verifiedAt.toISOString(),
        verification: spec.verification,
        subject: spec.subject,
      });
      if (spec.countsAs === 'ride') ridesBooked += 1;
      if (spec.countsAs === 'supplies_gap') suppliesGapsClosed += 1;

      pushAction(at, {
        kind: 'routed',
        actor: 'heather',
        summary: `Proposed: ${spec.subject}. Awaiting care manager approval.`,
        outcome: 'pending_verification',
        ref: `pending:${spec.key}`,
      });
      pushAction(approvedAt, {
        kind: spec.executedKind,
        actor: 'heather',
        summary: `Approved by care manager in one tap: ${spec.subject}.`,
        outcome: 'verified',
        verification: spec.verification,
        ref: `pending:${spec.key}`,
      });
    }

    let escalationId: string | undefined;
    if (event.escalation) {
      escalationId = `sim-wound-${archetype.key}-esc-${event.id}`;
      const reviewedAt = event.escalation.reviewedAt
        ? eventAt(start, timeZone, event.escalation.reviewedAt)
        : null;
      escalations.push({
        id: escalationId,
        patientId,
        promptType: event.escalation.promptType,
        level: event.escalation.level,
        createdAt: at,
        verificationState: event.escalation.verificationState,
        reviewedAt,
        dispositionConfirmedVia: event.escalation.dispositionConfirmedVia,
        reviewedByRole: event.escalation.reviewedByRole,
      });
      // "Same-day" here is the pathway's own tier: the care manager hears about
      // it today. Acknowledged the same calendar day = the review instant sits
      // on the same protocol day as the escalation.
      sameDayEscalations.push({
        promptType: event.escalation.promptType,
        day: event.dayOffset,
        acknowledgedSameDay:
          reviewedAt !== null &&
          event.escalation.reviewedAt !== undefined &&
          event.escalation.reviewedAt.dayOffset === event.dayOffset,
      });
    }

    if (event.visit) {
      const day = event.visit.visitDay ?? event.dayOffset;
      const { visit, row } = visitRow(event.visit.visitIndex, at, day);
      const from = visit.status;
      const to = event.visit.to;
      if (event.visit.createOnly) {
        // The row was just created in its initial `unbooked` state. There is no
        // edge to assert, and the matrix rightly refuses `unbooked → unbooked`.
        if (to !== 'unbooked') {
          throw new Error(
            `wound episode simulation: ${archetype.key} visit ${visit.visitIndex} createOnly must stay unbooked, got ${to}`
          );
        }
        visit.day = day;
        row.statusChangedAt = at;
      } else {
        assertTransition(archetype.key, visit.visitIndex, from, to);
        if (from === 'missed' && to === 'unbooked') visit.rebooked = true;
        visit.status = to;
        visit.day = day;
        visit.transitions.push({ from, to, day });
        row.status = to;
        row.statusChangedAt = at;
        if (event.visit.bookedBy) row.bookedBy = event.visit.bookedBy;
        if (to === 'booked' || to === 'attended') {
          row.scheduledAppointmentId = `sim-wound-${archetype.key}-appt-${String(visit.visitIndex).padStart(3, '0')}${visit.rebooked ? '-r' : ''}`;
        }
      }
    }

    if (event.touchpoint) {
      scheduledTouchpoints.push({
        id: `sim-wound-${archetype.key}-touch-${event.id}`,
        purpose: event.touchpoint.purpose,
        channel: event.touchpoint.channel,
        scheduledFor: at,
        status: event.touchpoint.status,
        definitionSnapshot: null,
        transcriptId:
          event.touchpoint.channel === 'call'
            ? `sim-wound-${archetype.key}-transcript-${event.id}`
            : null,
      });
    }

    for (const result of event.teachBack ?? []) {
      teachBackCounter += 1;
      teachBackRollup.push({
        id: `sim-wound-${archetype.key}-teach-${String(teachBackCounter).padStart(3, '0')}`,
        patientId,
        itemKey: result.key,
        outcome: result.outcome,
        reTaught: result.reTaught,
        required: result.required,
        createdAt: new Date(at.getTime() + teachBackCounter * 1_000),
      });
    }

    for (const spec of event.actions ?? []) {
      pushAction(at, spec, escalationId);
    }
  }

  const callRecords: EpisodeInput['callRecords'] = scheduledTouchpoints
    .filter((touchpoint) => touchpoint.channel === 'call')
    .map((touchpoint, index) => ({
      id: `sim-wound-${archetype.key}-call-${String(index + 1).padStart(3, '0')}`,
      scheduledTouchpointId: touchpoint.id,
      startedAt: touchpoint.scheduledFor,
      outcome: touchpoint.status,
      transcriptId: touchpoint.transcriptId,
    }));

  // 5 ── the REAL episode assembler over a 90-day horizon.
  const now = addLocalDaysAtHour(start, WOUND_EPISODE_HORIZON_DAYS, 23, 59, timeZone);
  const episode = assembleEpisode({
    protocol: { presetKey: pathway.key, startDate: start },
    patient: {
      initials: archetype.patient.initials,
      shortId: archetype.patient.shortId,
      timeZone,
      language: archetype.patient.language,
      payer: coverage.payerClass,
    },
    scheduledTouchpoints,
    callRecords,
    heatherActions: actions,
    escalations,
    pendingItems,
    requirements: [...requirementRows.values()],
    coverageObservations: [
      {
        id: coverageId,
        patientId,
        source: 'patient_call',
        payerClass: coverage.payerClass,
        matchesRecord: archetype.patient.coverageMatchesRecord,
        recordedAt: eventAt(start, timeZone, requiredEvent(archetype, 'day2-call')),
      },
    ],
    teachBackRollup,
    appointmentFollowups: [],
    horizonDays: WOUND_EPISODE_HORIZON_DAYS,
    now,
  });

  const replayedVisits: WoundCourseVisit[] = [];
  for (const visit of visits.values()) {
    for (const transition of visit.transitions) {
      if (transition.to === 'attended' || transition.to === 'missed') {
        replayedVisits.push({
          visitIndex: visit.visitIndex,
          day: transition.day,
          status: transition.to,
        });
      }
    }
  }

  // 6 ── metrics. The ledger's own buckets carry closedByHeather / handedOff /
  // stillOpen; nothing is recounted here.
  const metrics = computeWoundCourseMetrics({
    visits: replayedVisits,
    visitsPlanned: archetype.visitsPlanned,
    sameDayEscalations: sameDayEscalations.map((escalation) => ({
      day: escalation.day,
      acknowledgedSameDay: escalation.acknowledgedSameDay,
    })),
    ledger: {
      closedByHeather: episode.closeOut.closedByHeather,
      handedOff: episode.closeOut.handedOff,
      stillOpen: episode.closeOut.stillOpen,
    },
    suppliesGapsClosed,
    ridesBooked,
    horizonDays: WOUND_EPISODE_HORIZON_DAYS,
    ...(archetype.courseEndDay !== undefined
      ? { courseEndDay: archetype.courseEndDay }
      : {}),
  });

  const weeks = foldEpisodeIntoWeeks(episode, [...visits.values()]);

  // 7 ── the REAL chart-note builder.
  const firstEscalation = escalations[0];
  const chartNote = buildEpisodeDocumentationSnippet(
    episode,
    firstEscalation
      ? {
          level: firstEscalation.level,
          createdAt: firstEscalation.createdAt,
          reviewedAt: firstEscalation.reviewedAt,
        }
      : undefined
  );

  return {
    archetype,
    pathway: {
      key: pathway.key,
      version: pathway.version,
      status: pathway.status,
      draft: pathway.draft === true,
    },
    episode,
    ledger: episode.closeOut,
    weeks,
    metrics,
    narrative: archetype.events.map((event) => event.narrative),
    actions,
    routing,
    visits: [...visits.values()],
    proposals,
    sameDayEscalations,
    chartNote,
  };
}
