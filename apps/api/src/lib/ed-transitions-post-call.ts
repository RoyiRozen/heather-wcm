/**
 * The single post-contact orchestrator for the ED transitions loop
 * (FEATURE_ED_TRANSITIONS, off by default).
 *
 * After EVERY ED contact — a voice call or an SMS turn — exactly one entry
 * point runs the whole requirement pass, so there is one place to read and one
 * place to change:
 *
 *   1. sync requirements from the discharge document (idempotent re-read)
 *   2. reopen `missed` requirements (missed → unbooked) so routing runs again,
 *      counting the miss in `routing.missCount`
 *   3. route every open requirement that has not been routed yet: resolve
 *      coverage, load the org's active destinations, run the pure routing
 *      rules, apply the decision
 *   4. run the teach-back second reader for this transcript
 *
 * Each step is independently try/caught with one log line: a failure in one
 * step must never suppress the others, and none of them may ever fail the call
 * teardown that invoked this.
 *
 * Nothing here writes `followup_requirements.status` directly — every status
 * change goes through `transitionRequirementState`, and every routing action
 * goes through `applyRoutingDecision`.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import { getEligibilityProvider } from '../../../../packages/common/src/eligibility';
import type {
  FollowupRequirement,
  NewPendingItem,
  Patient,
} from '../../../../packages/storage/src/db';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { coverageObservationRepository } from '../../../../packages/storage/src/repositories/coverage-observation-repository';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { followupDestinationRepository } from '../../../../packages/storage/src/repositories/followup-destination-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { patientNeedsRepository } from '../../../../packages/storage/src/repositories/patient-needs-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { TIMING_PRIORS } from '../../../../packages/triage/src/cadence-evidence';
import { resolveCoverageForRouting } from '../../../../packages/triage/src/coverage-status';
import {
  routeFollowup,
  type FollowupDestination as RoutingDestination,
  type RequirementType,
  type RoutingInput,
} from '../../../../packages/triage/src/followup-routing';
import { transitionRequirementState } from '../../../../packages/triage/src/followup-requirement-state';
import { logHeatherHandoff } from '../../../../packages/triage/src/heather-action-sites';
import { proposeAction } from '../../../../packages/triage/src/heather-actions';
import { isMedicationAccessReason } from '../../../../packages/triage/src/medication-access';
import { heatherActionRepository } from '../../../../packages/storage/src/repositories/heather-action-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import {
  decideActionProposals,
  TRANSPORT_SMS_PROPOSAL_KEY,
  type BarrierMedication,
} from './ed-action-proposals';
import { isFeatureEnabled } from './feature-flags';
import { applyRoutingDecision } from './followup-routing-actions';
import { syncRequirementsFromDischarge } from './followup-requirements-sync';
import { runTeachBackPostCall } from './teach-back-post-call';

const logger = createLogger('ed-transitions-post-call');

export const ED_TRANSITIONS_PRESET_KEY = 'ed_transitions_7day';

/** A second miss is a handoff, not another automated attempt. */
export const SECOND_MISS_THRESHOLD = 2;

type SdohFlag = NonNullable<RoutingInput['sdohFlags']>[number];

const SDOH_FLAGS: SdohFlag[] = ['transportation', 'financial_strain', 'housing_stability'];

/** The `routing` jsonb, read defensively — anything non-object is "no routing". */
function readRouting(requirement: FollowupRequirement): Record<string, unknown> {
  const routing = requirement.routing;
  return routing && typeof routing === 'object' && !Array.isArray(routing)
    ? (routing as Record<string, unknown>)
    : {};
}

function readMissCount(requirement: FollowupRequirement): number {
  const raw = readRouting(requirement).missCount;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/**
 * Is this patient on the ED transitions preset? Nothing here runs otherwise.
 *
 * Exported because the voice layer needs the same answer BEFORE the call, to
 * decide whether record_coverage_status may be advertised: the flag alone is
 * not enough, since a WCM study-arm patient in a flag-on org must never gain a
 * tool. Never throws — a lookup failure reads as "not on the lane", which is
 * the conservative answer (no new tool).
 */
export async function isEdTransitionsPatient(patientId: string): Promise<boolean> {
  const protocols = await patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []);
  for (const protocol of protocols) {
    if (!protocol.templateId) continue;
    const template = await protocolTemplateRepository.findById(protocol.templateId).catch(() => null);
    if ((template?.presetKey || '') === ED_TRANSITIONS_PRESET_KEY) return true;
  }
  return false;
}

/**
 * The lane answer for a CONVERSATION — the one every per-patient tool list and
 * tool dispatch site should ask, exactly once per conversation or turn.
 *
 * FLAG FIRST, on purpose: with FEATURE_ED_TRANSITIONS off this returns false
 * without touching the database, so an HF check-in or a WCM study call on the
 * hot path gains no protocol/template lookup it did not already have. With the
 * flag on, a WCM ED study-arm patient still answers false, because "an ED call"
 * is not "the transitions lane".
 *
 * Never throws — a lookup failure reads as off-lane, which withholds a tool
 * and skips a write rather than adding either.
 */
export async function isEdTransitionsConversation(
  patientId: string | null | undefined
): Promise<boolean> {
  if (!patientId) return false;
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return false;
  try {
    return await isEdTransitionsPatient(patientId);
  } catch {
    return false;
  }
}

/**
 * The SDOH flags routing understands, read from the needs the existing
 * detector already wrote (`social` needs are summarized "Social need: <cat>";
 * a logistical barrier is a transportation signal). No second detector.
 */
async function loadSdohFlags(patientId: string): Promise<SdohFlag[]> {
  const needs = await patientNeedsRepository.listOpenForPatient(patientId).catch(() => []);
  const flags = new Set<SdohFlag>();
  for (const need of needs) {
    const summary = (need.summary ?? '').toLowerCase();
    for (const flag of SDOH_FLAGS) {
      if (summary.includes(flag.replace('_', ' ')) || summary.includes(flag)) flags.add(flag);
    }
    if (need.needType === 'logistical' && /transport|ride|bus|drive/.test(summary)) {
      flags.add('transportation');
    }
  }
  return [...flags];
}

function toRoutingDestinations(
  rows: Awaited<ReturnType<typeof followupDestinationRepository.listActiveForOrg>>
): RoutingDestination[] {
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind as RoutingDestination['kind'],
    label: row.label,
    specialties: Array.isArray(row.specialties) ? row.specialties : [],
    payerClasses: Array.isArray(row.payerClasses) ? row.payerClasses : [],
    schedulingMode: row.schedulingMode as RoutingDestination['schedulingMode'],
    phone: row.phone,
    address: row.address,
    notes: row.notes,
    priorityOrder: row.priorityOrder ?? 0,
    isActive: row.isActive !== false,
    ...(row.networkStatus
      ? { networkStatus: row.networkStatus as RoutingDestination['networkStatus'] }
      : {}),
  }));
}

/**
 * ONE care-team handoff for a requirement the patient has now missed twice.
 * Deduped on the requirement id, exactly like the routing task.
 */
async function raiseSecondMissHandoff(
  requirement: FollowupRequirement,
  missCount: number
): Promise<void> {
  const marker = `(req:${requirement.id})`;
  const existing = await pendingItemRepository
    .findByPatientIdAndType(requirement.patientId, 'appointment')
    .catch(() => []);
  if (
    existing.some(
      (item) =>
        (item.status === 'pending' || item.status === 'overdue') &&
        item.description.includes(marker) &&
        item.description.includes('missed twice')
    )
  ) {
    return;
  }

  const label = [requirement.requirementType, requirement.specialty].filter(Boolean).join(' / ');
  // heather-action: handoff (kind='handoff', reason from EXCEPTION_REASONS:
  // 'missed_twice', ref_type='pending_item') — the automated loop stops
  // here and a human owns the rebooking.
  const item = await pendingItemRepository.create({
    patientId: requirement.patientId,
    itemType: 'appointment',
    description: `[Follow-up] ${label} missed twice (${missCount} misses) — the care team owns rebooking ${marker}`,
    status: 'pending',
    source: 'system' as NewPendingItem['source'],
    resolutionOwner: 'care_team',
    requiresPatientAction: false,
  });

  // The dedupe above is what keeps this to ONE exception per requirement. This
  // runs post-call from the requirement pass, with no transcript in scope, so
  // promisedToPatientAt stays null and the queue shows "patient not yet told".
  if (item?.id) {
    await logHeatherHandoff({
      patientId: requirement.patientId,
      reason: 'missed_twice',
      summary: `The ${label} follow-up has now been missed twice, so the automated loop stopped and a person owns the rebooking.`,
      refType: 'pending_item',
      refId: item.id,
      vars: { requirement: label },
    });
  }
}

/**
 * Step 2: a missed requirement is reopened so routing can try again — and the
 * miss is counted. `transitionRequirementState` preserves `routing` across the
 * missed → unbooked edge (it only annotates `routing.previous`), so the new
 * count is written after the edge, through `setRouting`.
 */
async function reopenMissedRequirements(patientId: string, now: Date): Promise<number> {
  const all = await followupRequirementRepository.listForPatient(patientId);
  let reopened = 0;
  for (const requirement of all.filter((row) => row.status === 'missed')) {
    const result = await transitionRequirementState(requirement.id, 'unbooked', {
      reason: 'reopened_after_missed_visit',
      at: now,
    });
    if (!result.ok) continue;
    reopened += 1;

    const missCount = readMissCount(requirement) + 1;
    // The reopen cleared routedAt so step (3) re-routes; keep it cleared while
    // recording the miss count.
    await followupRequirementRepository.setRouting(
      requirement.id,
      { ...readRouting(result.requirement), missCount },
      result.requirement.routedAt ?? null
    );

    if (missCount >= SECOND_MISS_THRESHOLD) {
      await raiseSecondMissHandoff(requirement, missCount).catch((error) =>
        logger.error('Failed to raise the missed-twice handoff', error, {
          requirementId: requirement.id,
        })
      );
    }
  }
  return reopened;
}

/**
 * Route every open, un-routed requirement for one patient. Exported so the
 * coverage PATCH route can unblock `no_action_until_coverage_known` without
 * duplicating the loop.
 */
export async function routeOpenRequirementsForPatient(
  patientId: string,
  opts?: { now?: Date }
): Promise<{ routed: number }> {
  // Close the loop (C5.2): the care-loops lane is admitted as a second lane
  // (flag first, then the lane lookup). ED behaviour is unchanged.
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) {
    if (!isFeatureEnabled('FEATURE_CARE_LOOPS')) return { routed: 0 };
    const { isCareLoopsLanePatient } = await import('../../../../packages/storage/src/lib/care-loops-lane');
    if (!(await isCareLoopsLanePatient(patientId))) return { routed: 0 };
  }
  const now = opts?.now ?? new Date();

  const patient = await patientRepository.findById(patientId);
  if (!patient) return { routed: 0 };

  const unrouted = await followupRequirementRepository.listUnrouted(patientId);
  if (unrouted.length === 0) return { routed: 0 };

  const [latestObservation, destinationRows, sdohFlags] = await Promise.all([
    coverageObservationRepository.latestForPatient(patientId).catch(() => undefined),
    patient.organizationId
      ? followupDestinationRepository.listActiveForOrg(patient.organizationId).catch(() => [])
      : Promise.resolve([]),
    loadSdohFlags(patientId),
  ]);

  const eligibility = await getEligibilityProvider({
    readCareTeamObservation: async (id: string) => {
      const row = await coverageObservationRepository
        .latestForPatientBySource(id, 'care_team')
        .catch(() => undefined);
      return row
        ? {
            eligibilityStatus: row.eligibilityStatus ?? null,
            recordedAt: row.recordedAt,
            detail: row.detail ?? null,
          }
        : null;
    },
  })
    .check({ patientId, ...(patient.payer ? { payerClass: patient.payer } : {}) })
    .catch(() => null);

  const coverage = resolveCoverageForRouting(
    patient as Pick<Patient, 'payer'>,
    latestObservation
      ? {
          payerClass: latestObservation.payerClass ?? null,
          source: latestObservation.source ?? null,
          matchesRecord: latestObservation.matchesRecord ?? null,
        }
      : null,
    eligibility ? { status: eligibility.status } : null
  );
  const destinations = toRoutingDestinations(destinationRows);

  let routed = 0;
  for (const requirement of unrouted) {
    try {
      const decision = routeFollowup({
        requirement: {
          type: requirement.requirementType as RequirementType,
          specialty: requirement.specialty,
          dueBy: requirement.dueBy ? new Date(requirement.dueBy) : null,
        },
        coverage,
        destinations,
        ...(sdohFlags.length > 0 ? { sdohFlags } : {}),
        now,
      });
      await applyRoutingDecision(requirement, decision, {
        patient,
        now,
        payerClass: coverage.payerClass,
        coverageStatus: coverage.confidence,
      });
      routed += 1;
    } catch (error) {
      logger.error('Failed to route a follow-up requirement', error, {
        patientId,
        requirementId: requirement.id,
      });
    }
  }
  return { routed };
}

/** `assessNeedsFromTranscript`'s timing shape, so the reasoner sees one vocabulary. */
type NeedTimeSensitivity = {
  whenHelps: string;
  why: string;
  optimalWithinHours: number;
  decayHours: number;
  evidenceTag: string;
};

/** Hours from `now` inside which a due date makes the need urgent. */
export const REQUIREMENT_DUE_SOON_HOURS = 48;

/**
 * The timing prior for an unbooked requirement, sharpened by its own due date.
 *
 * The base is `TIMING_PRIORS.logistical` — the existing, reviewed prior for a
 * booking barrier ("solve it BEFORE the dependent event"), and the vocabulary
 * every other need row already speaks. `dueBy` is the dependent event, so it
 * is exactly the fact that should tighten the window rather than a second,
 * parallel scale:
 *
 *  - no `dueBy`          → the base prior, unchanged (48h / 96h).
 *  - due within 48 hours → `optimalWithinHours` becomes the hours actually
 *                          left (floored at 1, so it never reads as "now"),
 *                          and decay ends at the due date.
 *  - already past due    → 0h / 0h, the same "now" reading `clinical` carries,
 *                          because the visit window has already been missed.
 */
export function requirementTimeSensitivity(
  dueBy: Date | string | null | undefined,
  now: Date = new Date()
): NeedTimeSensitivity {
  const base = TIMING_PRIORS.logistical;
  const due = dueBy ? new Date(dueBy) : null;
  const dueMs = due && Number.isFinite(due.getTime()) ? due.getTime() : null;

  if (dueMs === null) {
    return {
      whenHelps: `within ${base.optimalWithinHours}h`,
      why: base.why,
      optimalWithinHours: base.optimalWithinHours,
      decayHours: base.decayHours,
      evidenceTag: base.evidenceTag,
    };
  }

  const hoursUntilDue = (dueMs - now.getTime()) / (60 * 60 * 1000);

  if (hoursUntilDue <= 0) {
    return {
      whenHelps: 'now (past due)',
      why: `${base.why} — this requirement is already past its due date`,
      optimalWithinHours: 0,
      decayHours: 0,
      evidenceTag: base.evidenceTag,
    };
  }

  if (hoursUntilDue <= REQUIREMENT_DUE_SOON_HOURS) {
    const optimalWithinHours = Math.max(1, Math.floor(hoursUntilDue));
    return {
      whenHelps: `within ${optimalWithinHours}h`,
      why: `${base.why} — this requirement is due within ${REQUIREMENT_DUE_SOON_HOURS}h`,
      optimalWithinHours,
      decayHours: Math.max(optimalWithinHours, Math.ceil(hoursUntilDue)),
      evidenceTag: base.evidenceTag,
    };
  }

  return {
    whenHelps: `within ${base.optimalWithinHours}h`,
    why: base.why,
    optimalWithinHours: base.optimalWithinHours,
    decayHours: base.decayHours,
    evidenceTag: base.evidenceTag,
  };
}

/**
 * The logistical needs the ED cadence reasoner should see, derived from the
 * requirements themselves: an unbooked requirement IS a logistical need, and
 * the reasoner already knows how to weigh one. Shaped like
 * `assessNeedsFromTranscript` rows — `timeSensitivity` included, so the
 * reasoner weighs an overdue booking the way it weighs every other urgent
 * need instead of reading these rows as untimed.
 */
export async function getOpenRequirementNeeds(
  patientId: string,
  opts?: { now?: Date }
): Promise<
  Array<{
    type: 'logistical';
    status: 'open';
    summary: string;
    evidence: Record<string, unknown> | null;
    timeSensitivity: NeedTimeSensitivity;
  }>
> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return [];
  const now = opts?.now ?? new Date();
  const open = await followupRequirementRepository.listOpenForPatient(patientId).catch(() => []);
  return open
    .filter((requirement) => requirement.status === 'unbooked')
    .map((requirement) => {
      const label = [requirement.requirementType, requirement.specialty]
        .filter(Boolean)
        .join(' / ');
      return {
        type: 'logistical' as const,
        status: 'open' as const,
        summary: `Follow-up requirement not yet booked: ${label}${
          requirement.dueBy ? ` (due by ${requirement.dueBy})` : ''
        }`,
        evidence: {
          requirementId: requirement.id,
          requirementType: requirement.requirementType,
          dueBy: requirement.dueBy ?? null,
        } as Record<string, unknown>,
        timeSensitivity: requirementTimeSensitivity(requirement.dueBy, now),
      };
    });
}

/**
 * G7 (step 5) — propose the one action a navigator can approve with one tap.
 *
 * A medication access barrier recorded on this contact becomes a PROPOSAL, not
 * a task: a `heather_actions` row awaiting approval, which the coordinator
 * placement sweep executes on the next minute pass once a human taps it. The
 * FEATURE_REFILL_ROUTING request to the prescriber still fires exactly as
 * today — this is in addition, because the two ask different people for
 * different things.
 *
 * Dedupe is per (patient, execution kind, day), read from the action rows
 * themselves: a patient who repeats the same barrier on two calls in a day
 * gets one proposal, and a navigator who already approved one is not asked
 * again.
 *
 * Never throws; a proposal is bookkeeping and must not be able to fail a call
 * teardown.
 */
export async function proposeActionsAfterContact(
  patientId: string,
  transcriptId: string | null,
  now: Date
): Promise<{ proposed: number }> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return { proposed: 0 };

  const patient = await patientRepository.findById(patientId);
  if (!patient) return { proposed: 0 };

  const [medications, destinationRows, todaysActions] = await Promise.all([
    medicationRepository.findWithOpenAccessBarrier(patientId).catch(() => []),
    patient.organizationId
      ? followupDestinationRepository.listActiveForOrg(patient.organizationId).catch(() => [])
      : Promise.resolve([]),
    heatherActionRepository
      .listForPatient(patientId, { from: startOfServerDay(now), to: now })
      .catch(() => []),
  ]);

  const barrierMedications: BarrierMedication[] = medications
    .filter(
      (medication): medication is typeof medication & { accessBarrierReason: string } =>
        isMedicationAccessReason(medication.accessBarrierReason)
    )
    .map((medication) => ({
      id: medication.id,
      name: medication.medicationName,
      barrier: medication.accessBarrierReason as BarrierMedication['barrier'],
      detail: medication.accessBarrierDetail,
      reportedAt: medication.accessBarrierReportedAt ?? now,
    }));
  if (barrierMedications.length === 0) return { proposed: 0 };

  // A row's dedupe key is the execution it carries, so an approved-and-executed
  // proposal still blocks a duplicate for the rest of the day.
  const alreadyProposedToday = todaysActions
    .map((action) => {
      const execution =
        action.execution && typeof action.execution === 'object'
          ? (action.execution as Record<string, unknown>)
          : null;
      if (!execution) return null;
      if (execution.type === 'third_party_call') return `third_party_call:${String(execution.callKind)}`;
      if (execution.type === 'sms_resource') return TRANSPORT_SMS_PROPOSAL_KEY;
      return null;
    })
    .filter((key): key is string => Boolean(key));

  const proposals = decideActionProposals({
    medications: barrierMedications,
    destinations: destinationRows.map((row) => ({
      id: row.id,
      kind: row.kind,
      label: row.label,
      phone: row.phone,
      notes: row.notes,
      address: row.address,
      isActive: row.isActive !== false,
    })),
    alreadyProposedToday,
    pharmacy: resolvePatientPharmacy(patient),
  });

  let proposed = 0;
  for (const proposal of proposals) {
    try {
      const row = await proposeAction({
        patientId,
        transcriptId,
        kind: proposal.kind,
        summary: proposal.summary,
        execution: proposal.execution as Parameters<typeof proposeAction>[0]['execution'],
      });
      if (row) proposed += 1;
    } catch (error) {
      logger.error('Failed to propose an ED action', error, { patientId, kind: proposal.kind });
    }
  }
  if (proposed > 0) {
    logger.info('ED transitions proposed one-tap actions', {
      callflowEvent: 'ed_transitions.actions.proposed',
      patientId,
      proposed,
    });
  }
  return { proposed };
}

/**
 * The dedupe window: midnight today, server-local. Deliberately NOT the
 * patient's zone — this is an operational "have we already asked the navigator
 * about this today" window, not a clinical date, and the navigator reads the
 * queue in the server's day.
 */
function startOfServerDay(now: Date): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
}

/**
 * The pharmacy to dial, when one is on file. `caseContext` is the only place
 * this product records one; absent a phone there is nothing to call, and
 * `decideActionProposals` simply produces no pharmacy proposal.
 */
function resolvePatientPharmacy(patient: Patient): { name: string; phone: string } | null {
  if (!patient.caseContext) return null;
  try {
    const parsed = JSON.parse(patient.caseContext) as Record<string, unknown>;
    const pharmacy =
      parsed.pharmacy && typeof parsed.pharmacy === 'object' && !Array.isArray(parsed.pharmacy)
        ? (parsed.pharmacy as Record<string, unknown>)
        : null;
    const phone = typeof pharmacy?.phone === 'string' ? pharmacy.phone.trim() : '';
    if (!phone) return null;
    const name = typeof pharmacy?.name === 'string' && pharmacy.name.trim() ? pharmacy.name.trim() : 'the pharmacy';
    return { name, phone };
  } catch {
    return null;
  }
}

export interface EdTransitionsPostCallArgs {
  patientId: string;
  transcriptId?: string | null;
  channel: 'voice' | 'sms';
  callVariant?: string | null;
  purpose?: string | null;
}

/** The repository reads the derivation needs, injectable so tests need no DB. */
export interface CallContextDeps {
  findCallRecordByTranscriptId: (
    transcriptId: string
  ) => Promise<{ id: string } | null | undefined>;
  findChecklistByCallRecordId: (
    callRecordId: string
  ) => Promise<{ scheduledTouchpointId?: string | null } | null | undefined>;
  findScheduledTouchpointById: (
    id: string
  ) => Promise<{ definitionSnapshot?: unknown } | null | undefined>;
}

function defaultCallContextDeps(): CallContextDeps {
  return {
    findCallRecordByTranscriptId: (transcriptId) =>
      callRecordRepository.findByTranscriptId(transcriptId),
    findChecklistByCallRecordId: (callRecordId) =>
      interactionChecklistRepository.findByCallRecordId(callRecordId),
    findScheduledTouchpointById: async (id) =>
      (await patientProtocolRepository.findScheduledTouchpointWithDetails(id))
        ?.scheduledTouchpoint ?? null,
  };
}

/**
 * The call's `purpose` and `callVariant`, derived from the transcript when the
 * caller could not supply them.
 *
 * The voice teardown in `ws/realtime.ts` does not carry either one: it knows
 * the transcript and the patient and nothing else about which touchpoint
 * placed the call. Without them `runTeachBackPostCall` never sees a
 * teach-back call type, so the unclosed-required-teach-back need never fires
 * on the voice path — the exact loop the ED cadence depends on.
 *
 * The durable link is two hops, because `call_records` carries no
 * `scheduled_touchpoint_id`:
 *
 *   transcript → call_records.transcript_id (linked by the Twilio status
 *   webhook) → interaction_checklists.call_record_id (written by
 *   `protocol-executor` right after it dials) → the checklist's
 *   `scheduled_touchpoint_id` → that touchpoint's `definitionSnapshot`,
 *   which is where `purpose` and `callVariant` are recorded.
 *
 * Never throws: any missing hop returns nulls, which is exactly today's
 * behaviour on the voice path.
 */
export async function deriveCallContextFromTranscript(
  transcriptId: string | null | undefined,
  deps: CallContextDeps = defaultCallContextDeps()
): Promise<{ callVariant: string | null; purpose: string | null }> {
  const empty = { callVariant: null, purpose: null };
  if (!transcriptId) return empty;
  try {
    const callRecord = await deps.findCallRecordByTranscriptId(transcriptId);
    if (!callRecord?.id) return empty;

    const checklist = await deps.findChecklistByCallRecordId(callRecord.id);
    const touchpointId = checklist?.scheduledTouchpointId;
    if (!touchpointId) return empty;

    const touchpoint = await deps.findScheduledTouchpointById(touchpointId);
    const snapshot = touchpoint?.definitionSnapshot;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return empty;

    const fields = snapshot as Record<string, unknown>;
    const read = (key: string): string | null => {
      const value = fields[key];
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    };
    return { callVariant: read('callVariant'), purpose: read('purpose') };
  } catch (error) {
    logger.warn('Could not derive the call variant/purpose from the transcript', {
      transcriptId,
      error: error instanceof Error ? error.message : String(error),
    });
    return empty;
  }
}

/** The one post-contact pass. Never throws — every step is independently caught. */
export async function runEdTransitionsPostCall(
  args: EdTransitionsPostCallArgs
): Promise<{ ran: boolean }> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return { ran: false };
  if (!args.patientId) return { ran: false };

  let onPreset = false;
  try {
    onPreset = await isEdTransitionsPatient(args.patientId);
  } catch (error) {
    logger.error('Failed to resolve the ED transitions preset for a patient', error, {
      patientId: args.patientId,
    });
    return { ran: false };
  }
  if (!onPreset) return { ran: false };

  const now = new Date();

  // (1) Requirements from the discharge document (idempotent).
  try {
    await syncRequirementsFromDischarge(args.patientId);
  } catch (error) {
    logger.error('ED transitions post-call: requirement sync failed', error, {
      patientId: args.patientId,
    });
  }

  // (2) Reopen missed requirements so routing can run again.
  try {
    await reopenMissedRequirements(args.patientId, now);
  } catch (error) {
    logger.error('ED transitions post-call: reopening missed requirements failed', error, {
      patientId: args.patientId,
    });
  }

  // (3) Route everything still open and un-routed.
  try {
    await routeOpenRequirementsForPatient(args.patientId, { now });
  } catch (error) {
    logger.error('ED transitions post-call: routing pass failed', error, {
      patientId: args.patientId,
    });
  }

  // (4) Teach-back second reader for this contact's transcript. The voice
  // teardown supplies neither the variant nor the purpose, so derive them from
  // the transcript's own call record when they are absent — otherwise the
  // unclosed-required-teach-back need never fires on a voice call.
  try {
    let callVariant = args.callVariant ?? null;
    let purpose = args.purpose ?? null;
    if (!callVariant && !purpose) {
      const derived = await deriveCallContextFromTranscript(args.transcriptId);
      callVariant = derived.callVariant;
      purpose = derived.purpose;
    }
    await runTeachBackPostCall({
      patientId: args.patientId,
      transcriptId: args.transcriptId ?? null,
      callVariant,
      purpose,
    });
  } catch (error) {
    logger.error('ED transitions post-call: teach-back second reader failed', error, {
      patientId: args.patientId,
      transcriptId: args.transcriptId,
    });
  }

  // (5) Propose the one-tap actions this contact earned (G7). Never a pending
  // item: an approval is a Heather action the navigator taps, and the existing
  // coordinator placement sweep executes it on the next minute pass.
  try {
    await proposeActionsAfterContact(args.patientId, args.transcriptId ?? null, now);
  } catch (error) {
    logger.error('ED transitions post-call: action proposal pass failed', error, {
      patientId: args.patientId,
    });
  }

  logger.info('ED transitions post-call pass complete', {
    callflowEvent: 'ed_transitions.post_call.complete',
    patientId: args.patientId,
    channel: args.channel,
  });
  return { ran: true };
}
