/**
 * Pure, deterministic care-loop simulation (close the loop, C8.1).
 *
 * Both demo patients from their committed FHIR bundles, over 7 days, through
 * the REAL modules: mapDischargeBundle → planCareLoops → decideNextLoopStep,
 * with every status change checked against the same edge matrix and edge rules
 * (canTransitionLoop + checkEdgeRules + evidenceTarget), every call answer
 * mapped by loopUpdateFromCallOutcome, and every details write validated per
 * kind. Counterparts (pharmacy, offices, supplier, agency, ride line, payer,
 * EHR reads) and patient replies come from demo/sim/counterparts.json.
 *
 * No database, network, model, wall clock or randomness: the same inputs give
 * the same bytes. It does not call the worker (which executes through the
 * database); it mirrors the worker's step handling in memory, rung names
 * included, so the ladder sees the same attempt log it would in production.
 */
import type { FhirResource } from 'fhir/r4';
import type { DischargeFacts } from '../../../../../packages/common/src/discharge-facts-types';
import type { CareLoop, CareLoopKind, CareLoopStatus, CareLoopVerifiedBy } from '../../../../../packages/storage/src/schema';
import { decideNextLoopStep, type LadderContext, type LoopStep } from '../../../../../packages/triage/src/care-loop-ladder';
import { planCareLoops } from '../../../../../packages/triage/src/care-loop-plan';
import { policyFor, type CareLoopPolicies } from '../../../../../packages/triage/src/care-loop-policies';
import { canTransitionLoop, checkEdgeRules, evidenceTarget } from '../../../../../packages/triage/src/care-loop-state';
import { mergeLoopDetails, validateLoopDetails, type PatientLoopUpdate } from '../../../../../packages/triage/src/care-loop-details';
import { loopUpdateFromCallOutcome, type CallFindings } from '../../../../../packages/triage/src/care-loop-call-outcome';
import { renderPatientReceiptText } from '../../../../../packages/triage/src/care-loop-agenda';
import { toAgendaLoop } from '../../../../../packages/triage/src/care-loop-tools';
import { EXCEPTION_PROPOSED_ACTION_TEMPLATES, type ExceptionReason } from '../../../../../packages/triage/src/exceptions';
import type { CareLoopProposalAction } from '../../../../../packages/triage/src/heather-actions';
import { computeCareLoopMetrics } from '../../metrics/care-loops';
import { mapDischargeBundle } from '../ehr/discharge-facts';
import { loopTitle, proposalSummary } from './text';

const MIN = 60_000;
const HOUR = 60 * MIN;
const TICK_MINUTES = 10;
export const SIM_DAYS = 7;

export interface Counterparts {
  version: number;
  callMinutes: number;
  careTeamApproveMinutes: number;
  patients: Record<string, { contactsAtHours: number[]; teachBack?: { atHour: number; score: number }; replies: Record<string, PatientLoopUpdate> }>;
  payer: {
    eligibility: Record<string, { status: 'active' | 'inactive'; testMode?: boolean; transportBenefit?: boolean }>;
    priorAuth: Record<string, { onSubmit: 'pended' | 'approved' | 'denied'; onInquiry: Array<'pended' | 'approved' | 'denied'> }>;
  };
  ehr: Record<string, { dispensed: Record<string, boolean>; attended: boolean; resultFinalAfterHours: Record<string, number> }>;
  calls: Record<string, Record<string, Record<string, Array<Record<string, unknown>>>>>;
}

export interface SimPatientInput {
  key: string;
  bundleResources: FhirResource[];
  orgConfig: { priorAuthEnabled: boolean; teachBackEligible: boolean; diagnosisRoute: 'hf' | 'ed' };
}

export type SimActor = 'heather' | 'care_team' | 'patient' | 'counterpart' | 'payer' | 'ehr';

export interface SimEvent {
  patientKey: string;
  /** Minutes since this patient's discharge. */
  t: number;
  label: string;
  loop: string;
  actor: SimActor;
  text: string;
}

export interface SimLoopOutcome {
  specKey: string;
  kind: CareLoopKind;
  title: string;
  status: CareLoopStatus;
  verifiedBy: CareLoopVerifiedBy | null;
  evidenceKey: string | null;
  closedAtHour: number | null;
  patientAsks: number;
  handoffReason: string | null;
  testMode: boolean;
  mockPayer: boolean;
}

export interface SimPatientResult {
  key: string;
  initials: string;
  shortId: string;
  language: 'en' | 'es';
  dischargeAt: string;
  loops: SimLoopOutcome[];
  receipts: Array<{ t: number; label: string; text: string }>;
  events: SimEvent[];
}

export interface CareLoopSimResult {
  patients: SimPatientResult[];
  metrics: ReturnType<typeof computeCareLoopMetrics>;
}

interface Proposal {
  action: CareLoopProposalAction;
  state: 'awaiting_approval' | 'approved' | 'executed' | 'declined';
  createdAt: number;
}

interface Coordinator {
  status: string;
  callKind: string;
  purpose: string;
  resolveAt: number;
}

interface Requirement {
  status: 'unbooked' | 'booked' | 'attended' | 'missed';
  routed: boolean;
  schedulingMode: string | null;
  appointmentAt: string | null;
  attendanceSource?: CareLoopVerifiedBy | null;
}

interface SimLoop {
  row: CareLoop;
  dependsOnSpecKey: string | null;
  nextCheckAt: number;
  proposal: Proposal | null;
  coordinator: Coordinator | null;
  requirement: Requirement | null;
  ehr: LadderContext['ehr'];
  counterpartRole: string | null;
}

interface PatientWorld {
  key: string;
  facts: DischargeFacts;
  t0: number;
  language: 'en' | 'es';
  orgConfig: SimPatientInput['orgConfig'];
  loops: SimLoop[];
  eligibility: LadderContext['eligibility'];
  teachBackScore: number | null;
  events: SimEvent[];
  receipts: SimPatientResult['receipts'];
  lastReceiptDay: number;
  handoffSeq: number;
  roles: Set<string>;
}

function label(t: number): string {
  const day = Math.floor(t / (24 * 60));
  const rem = t - day * 24 * 60;
  return `Day ${day} +${String(Math.floor(rem / 60)).padStart(2, '0')}:${String(rem % 60).padStart(2, '0')}`;
}

function iso(world: PatientWorld, t: number): string {
  return new Date(world.t0 + t * MIN).toISOString();
}

function log(world: PatientWorld, t: number, loop: SimLoop | null, actor: SimActor, text: string) {
  world.events.push({ patientKey: world.key, t, label: label(t), loop: loop ? loopTitle(loop.row) : '—', actor, text });
}

function attempt(loop: SimLoop, world: PatientWorld, t: number, rung: string, outcome: string, note?: string) {
  loop.row.attempts = [...loop.row.attempts, { at: iso(world, t), rung, outcome, ...(note ? { note } : {}) }];
}

function patch(loop: SimLoop, p: Record<string, unknown>) {
  const merged = mergeLoopDetails(loop.row.details, p);
  const valid = validateLoopDetails(loop.row.kind, merged);
  if (!valid.ok) throw new Error(`sim: invalid details for ${loop.row.specKey}: ${valid.issues.join('; ')}`);
  loop.row.details = valid.details;
}

/** The one status writer of the simulation: the real edge matrix and edge rules. */
function transition(loop: SimLoop, world: PatientWorld, t: number, to: CareLoopStatus, input: Parameters<typeof checkEdgeRules>[2]) {
  if (!canTransitionLoop(loop.row.status, to)) throw new Error(`sim: illegal edge ${loop.row.status} → ${to} on ${loop.row.specKey}`);
  const rule = checkEdgeRules(loop.row, to, input);
  if (rule) throw new Error(`sim: edge rule refused ${loop.row.status} → ${to} on ${loop.row.specKey}: ${rule}`);
  loop.row.status = to;
  loop.row.version += 1;
  if (to === 'closed_verified' || to === 'closed_reported') {
    loop.row.closure = { ...input.closure!, at: iso(world, t) } as CareLoop['closure'];
    loop.row.closedAt = new Date(world.t0 + t * MIN);
  }
  if (to === 'handed_off') {
    loop.row.handoffActionId = input.handoffActionId ?? null;
    patch(loop, { handoffReason: input.reason ?? undefined });
  }
}

function applyEvidence(loop: SimLoop, world: PatientWorld, t: number, ev: { source: CareLoopVerifiedBy; key: string; closes: boolean; update?: PatientLoopUpdate; testMode?: boolean; mock?: boolean }) {
  const entry = { source: ev.source, key: ev.key, at: iso(world, t), ...(ev.testMode ? { testMode: true } : {}), ...(ev.mock ? { mock: true } : {}) };
  const p: Record<string, unknown> = { evidence: [...((loop.row.details.evidence as unknown[]) ?? []), entry] };
  if (ev.source === 'patient_report' && ev.update) {
    p.patientReports = [...((loop.row.details.patientReports as unknown[]) ?? []), { update: ev.update, at: iso(world, t) }];
    const ask = loop.row.details.ask as { answeredAt?: string } | undefined;
    if (ask && !ask.answeredAt) p.ask = { ...ask, answeredAt: iso(world, t) };
  }
  patch(loop, p);
  const target = evidenceTarget(loop.row, ev);
  if (target) transition(loop, world, t, target, { closure: { verifiedBy: ev.source, evidenceKey: ev.key, at: iso(world, t) } as never, actor: { type: ev.source === 'patient_report' ? 'patient' : 'heather' } });
}

function patientKeyOf(facts: DischargeFacts): string {
  return (facts.patient.phoneRoleKey ?? 'patient').replace(/_patient$/, '');
}

function qualifiersFor(loop: SimLoop, world: PatientWorld): string[] {
  const q: string[] = [];
  if (loop.row.kind === 'prescription_fill' && (loop.row.details.fill as { criticalStart?: boolean } | undefined)?.criticalStart) q.push('critical_start');
  if (loop.row.kind === 'followup_visit') q.push(world.orgConfig.diagnosisRoute);
  return q;
}

function answerFor(cp: Counterparts, role: string, purpose: string, keys: string[], attemptIndex: number): Record<string, unknown> | null {
  const byPurpose = cp.calls[role]?.[purpose];
  if (!byPurpose) return null;
  for (const k of [...keys, '*']) {
    const list = byPurpose[k];
    if (list?.length) return list[Math.min(attemptIndex, list.length - 1)];
  }
  return null;
}

function contextFor(loop: SimLoop, world: PatientWorld, policies: CareLoopPolicies): LadderContext {
  const dep = loop.dependsOnSpecKey ? world.loops.find((l) => l.row.specKey === loop.dependsOnSpecKey) : null;
  const rideFor = (loop.row.details.ride as { forLoopSpecKey?: string } | undefined)?.forLoopSpecKey;
  const target = rideFor ? world.loops.find((l) => l.row.specKey === rideFor) : null;
  return {
    policy: policyFor(policies, loop.row.kind, qualifiersFor(loop, world)),
    ehrAvailable: true,
    ehr: loop.ehr ?? null,
    eligibility: world.eligibility ?? null,
    requirement: loop.requirement,
    coordinator: loop.coordinator ? { status: loop.coordinator.status, callKind: loop.coordinator.callKind as never } : null,
    dependency: dep ? { kind: dep.row.kind, status: dep.row.status } : null,
    proposal: loop.proposal ? { action: loop.proposal.action, state: loop.proposal.state } : null,
    targetVisit: target ? { appointmentAt: target.requirement?.appointmentAt ?? null, status: target.row.status } : null,
    pcpBookingPending: false,
    canCallCounterpart: loop.row.kind === 'transport' ? world.roles.has('ride_line') : Boolean(loop.counterpartRole),
    teachBackBestScore: world.teachBackScore,
  };
}

function executeStep(step: LoopStep, loop: SimLoop, world: PatientWorld, t: number, cp: Counterparts, policies: CareLoopPolicies) {
  const policy = policyFor(policies, loop.row.kind, qualifiersFor(loop, world));
  const recheck = t + policy.recheckEveryHours * 60;
  switch (step.type) {
    case 'wait':
      loop.nextCheckAt = Math.max(t + TICK_MINUTES, Math.round((new Date(step.until).getTime() - world.t0) / MIN));
      return;
    case 'record_check': {
      if (step.check === 'eligibility') {
        const e = cp.payer.eligibility[world.key];
        world.eligibility = { status: e?.status ?? 'unknown', checkedAt: iso(world, t), transportBenefit: e?.transportBenefit ?? false };
        const rung = step.reason === 'benefit_check' ? 'benefit_check' : 'eligibility_check';
        attempt(loop, world, t, rung, world.eligibility.status);
        if (loop.row.kind === 'coverage_active') patch(loop, { coverage: { status: world.eligibility.status, checkedAt: iso(world, t), ...(e?.testMode ? { testMode: true } : {}) } });
        log(world, t, loop, 'payer', `${rung === 'benefit_check' ? 'Ride benefit' : 'Eligibility'} check with the payer: ${world.eligibility.status}${e?.testMode ? ' (test mode)' : ''}.`);
        if (loop.row.kind === 'coverage_active' && world.eligibility.status === 'active') {
          applyEvidence(loop, world, t, { source: 'payer', key: 'eligibility_active', closes: true, testMode: e?.testMode });
          log(world, t, loop, 'heather', 'Closed: the payer confirmed the insurance is active.');
        }
        loop.nextCheckAt = t;
        return;
      }
      if (step.check === 'pa_inquire') {
        const script = cp.payer.priorAuth[world.key];
        const done = loop.row.attempts.filter((a) => a.rung === 'pa_inquire').length;
        const decision = script?.onInquiry[Math.min(done, (script?.onInquiry.length ?? 1) - 1)] ?? 'pended';
        attempt(loop, world, t, 'pa_inquire', decision);
        patch(loop, { pa: { status: decision, inquiries: done + 1, ...(decision === 'approved' ? { authorizationNumber: 'AUTH-SIM-0001', decidedAt: iso(world, t) } : {}) } });
        log(world, t, loop, 'payer', `Asked the payer for a decision (mock payer): ${decision}.`);
        if (decision === 'approved') {
          applyEvidence(loop, world, t, { source: 'payer', key: 'pa_approved', closes: true, mock: true });
          log(world, t, loop, 'heather', 'Closed: the payer approved the prior authorization.');
          for (const dependent of world.loops.filter((l) => l.dependsOnSpecKey === loop.row.specKey)) {
            patch(dependent, { releasedAt: iso(world, t) });
            attempt(dependent, world, t, 'released', 'dependency_closed');
            dependent.nextCheckAt = t;
            log(world, t, dependent, 'heather', 'Released: the approval came through, booking can start.');
          }
          return;
        }
        loop.nextCheckAt = recheck;
        return;
      }
      // EHR re-reads.
      const ehr = cp.ehr[world.key];
      if (step.reason === 'ehr_dispense') {
        const item = String((loop.row.details.labels as Record<string, string> | undefined)?.item ?? '');
        const dispensed = ehr?.dispensed[item] ?? false;
        loop.ehr = { dispensed, checkedAt: iso(world, t) };
        attempt(loop, world, t, 'ehr_dispense', dispensed ? 'dispensed' : 'not_dispensed');
        log(world, t, loop, 'ehr', dispensed ? 'The chart shows the medicine was dispensed.' : 'The chart shows no dispense yet.');
        if (dispensed) {
          applyEvidence(loop, world, t, { source: 'ehr', key: 'ehr_dispensed', closes: true });
          log(world, t, loop, 'heather', 'Closed: dispense confirmed in the chart.');
        }
        loop.nextCheckAt = t;
        return;
      }
      if (step.reason === 'ehr_attendance') {
        const fulfilled = ehr?.attended ?? false;
        loop.ehr = { fulfilled, checkedAt: iso(world, t) };
        attempt(loop, world, t, 'ehr_attendance', fulfilled ? 'fulfilled' : 'not_fulfilled');
        log(world, t, loop, 'ehr', fulfilled ? 'The chart shows the visit happened.' : 'The chart does not show the visit yet.');
        loop.nextCheckAt = t;
        return;
      }
      // result_reread
      const labelText = String((loop.row.details.labels as Record<string, string> | undefined)?.label ?? '');
      const finalAfter = ehr?.resultFinalAfterHours[labelText];
      const final = typeof finalAfter === 'number' && t >= finalAfter * 60;
      const rereads = ((loop.row.details.result as { rereads?: number } | undefined)?.rereads ?? 0) + 1;
      loop.ehr = { final, status: final ? 'final' : 'preliminary', checkedAt: iso(world, t) };
      patch(loop, { result: { status: final ? 'final' : 'preliminary', rereads, ...(final ? { finalAt: iso(world, t) } : {}) } });
      attempt(loop, world, t, 'result_reread', final ? 'final' : 'preliminary');
      log(world, t, loop, 'ehr', final ? 'The result is final (value not shown; it goes to a clinician).' : 'The result is still preliminary.');
      loop.nextCheckAt = final ? t : recheck;
      return;
    }
    case 'third_party_call': {
      const role = loop.row.kind === 'transport' ? 'ride_line' : loop.counterpartRole!;
      loop.coordinator = { status: 'calling', callKind: step.callKind, purpose: step.purpose, resolveAt: t + cp.callMinutes };
      attempt(loop, world, t, 'third_party_call', 'call_requested', step.purpose);
      log(world, t, loop, 'heather', `Calling the ${role.replace(/_/g, ' ')} (${step.purpose.replace(/_/g, ' ')}).`);
      loop.nextCheckAt = t + cp.callMinutes;
      return;
    }
    case 'propose':
      loop.proposal = { action: step.action, state: 'awaiting_approval', createdAt: t };
      patch(loop, step.action === 'pa_submit' ? { pa: { status: 'awaiting_approval' } } : {});
      log(world, t, loop, 'heather', `Asked the care team for one tap: ${proposalSummary(step.action, loop.row)}`);
      loop.nextCheckAt = recheck;
      return;
    case 'patient_agenda':
      patch(loop, { ask: { key: step.askKey, urgency: step.urgency, askedAt: iso(world, t) } });
      loop.row.patientAsks += 1;
      attempt(loop, world, t, 'patient_agenda', step.askKey);
      log(world, t, loop, 'heather', `Added one question for the patient's next contact (${step.askKey.replace(/^ask_/, '').replace(/_/g, ' ')}).`);
      loop.nextCheckAt = recheck;
      return;
    case 'handoff': {
      world.handoffSeq += 1;
      const proposed = EXCEPTION_PROPOSED_ACTION_TEMPLATES[step.exception as ExceptionReason]({ item: step.item, outcome: step.outcome, requirement: step.item });
      transition(loop, world, t, 'handed_off', { reason: step.exception, handoffActionId: `sim-handoff-${world.key}-${world.handoffSeq}`, actor: { type: 'heather' } });
      attempt(loop, world, t, 'handoff', step.exception);
      log(world, t, loop, 'care_team', `Handed to the care team (${step.exception.replace(/_/g, ' ')}): ${proposed}`);
      return;
    }
    case 'close': {
      const target = step.verifiedBy === 'patient_report' ? 'closed_reported' : 'closed_verified';
      transition(loop, world, t, target, { closure: { verifiedBy: step.verifiedBy, evidenceKey: step.evidenceKey, at: iso(world, t) } as never, actor: { type: step.verifiedBy === 'care_team' ? 'care_team' : 'heather' } });
      log(world, t, loop, 'heather', step.verifiedBy === 'patient_report' ? 'Closed on the patient\'s word ("you told me").' : `Closed: confirmed by ${VERIFIED_BY_TEXT[step.verifiedBy] ?? step.verifiedBy}.`);
      return;
    }
    case 'route':
      if (loop.requirement) loop.requirement.routed = true;
      attempt(loop, world, t, 'route', 'requested');
      loop.nextCheckAt = t + 60;
      return;
    case 'spawn_loop':
      // Not reached by the demo script (no referral-only destination); recorded if it ever is.
      attempt(loop, world, t, 'spawn_loop', step.kind);
      log(world, t, loop, 'heather', `Would open a ${step.kind.replace(/_/g, ' ')} loop.`);
      loop.nextCheckAt = recheck;
      return;
  }
}

function resolveCall(loop: SimLoop, world: PatientWorld, t: number, cp: Counterparts) {
  const c = loop.coordinator!;
  const role = loop.row.kind === 'transport' ? 'ride_line' : loop.counterpartRole!;
  const labels = (loop.row.details.labels as Record<string, string> | undefined) ?? {};
  const prior = loop.row.attempts.filter((a) => a.rung === 'third_party_call' && a.note === c.purpose).length - 1;
  const answer = answerFor(cp, role, c.purpose, [labels.item ?? '', world.key].filter(Boolean), prior) ?? {};

  if (c.purpose === 'booking') {
    const inHours = Number(answer.bookInHours ?? 72);
    const at = iso(world, inHours * 60);
    loop.requirement = { ...(loop.requirement ?? { routed: true, schedulingMode: null }), status: 'booked', appointmentAt: at } as Requirement;
    patch(loop, { visit: { ...((loop.row.details.visit as Record<string, unknown>) ?? {}), appointmentAt: at, bookedAt: iso(world, t) } });
    c.status = 'booked';
    log(world, t, loop, 'counterpart', `The ${role.replace(/_/g, ' ')} booked the visit for ${label(inHours * 60)}.`);
    return;
  }

  const findings: CallFindings = { reached: 'human' };
  if (answer.prescriptionStatus) findings.prescriptionStatus = answer.prescriptionStatus as CallFindings['prescriptionStatus'];
  if (answer.barrier) findings.barrier = String(answer.barrier);
  if (answer.recordsReceived !== undefined) findings.recordsReceived = Boolean(answer.recordsReceived);
  if (answer.deliveryInDays !== undefined) findings.deliveryDate = iso(world, Number(answer.deliveryInDays) * 24 * 60).slice(0, 10);
  if (answer.agencyAccepted !== undefined) findings.agencyAccepted = Boolean(answer.agencyAccepted);
  if (answer.startInDays !== undefined) findings.startOfCareDate = iso(world, Number(answer.startInDays) * 24 * 60).slice(0, 10);
  if (answer.firstVisitHappened !== undefined) findings.firstVisitHappened = Boolean(answer.firstVisitHappened);
  if (c.purpose === 'attendance') findings.patientAttended = true;
  if (answer.pickupHoursBeforeVisit !== undefined) {
    const rideFor = (loop.row.details.ride as { forLoopSpecKey?: string } | undefined)?.forLoopSpecKey;
    const visitAt = world.loops.find((l) => l.row.specKey === rideFor)?.requirement?.appointmentAt;
    const pickup = visitAt ? new Date(new Date(visitAt).getTime() - Number(answer.pickupHoursBeforeVisit) * HOUR).toISOString() : iso(world, t + 24 * 60);
    findings.booked = { when: pickup, iso: pickup };
  }

  const update = loopUpdateFromCallOutcome({ loopKind: loop.row.kind, callKind: c.callKind as never, purpose: c.purpose, findings, at: new Date(world.t0 + t * MIN) });
  c.status = 'done';
  if (!update) return;
  log(world, t, loop, 'counterpart', update.summary);
  if (update.patch) patch(loop, update.patch);
  if (update.requirementAttendance && loop.requirement) {
    loop.requirement.status = update.requirementAttendance;
    loop.requirement.attendanceSource = 'third_party_call';
  }
  if (update.evidence) applyEvidence(loop, world, t, { source: 'third_party_call', key: update.evidence.key, closes: update.evidence.closes });
}

function careTeamTaps(loop: SimLoop, world: PatientWorld, t: number, cp: Counterparts) {
  const p = loop.proposal;
  if (!p || p.state !== 'awaiting_approval' || t < p.createdAt + cp.careTeamApproveMinutes) return;
  p.state = 'approved';
  log(world, t, loop, 'care_team', 'One tap: approved.');
  // Execution (what executeApprovedCareLoopProposals does for each action).
  if (p.action === 'pa_submit') {
    const decision = cp.payer.priorAuth[world.key]?.onSubmit ?? 'pended';
    patch(loop, { pa: { status: decision === 'approved' ? 'approved' : decision, submittedAt: iso(world, t), trackingId: 'PEND-SIM-0001', mockPayer: true } });
    transition(loop, world, t, 'waiting_external', { actor: { type: 'heather' } });
    log(world, t, loop, 'payer', `Sent the prior authorization (mock payer): ${decision}.`);
    p.state = 'executed';
    loop.nextCheckAt = t + policyRecheck(loop, world) * 60;
  } else if (p.action === 'result_reviewed') {
    patch(loop, { result: { ...((loop.row.details.result as Record<string, unknown>) ?? {}), reviewedAt: iso(world, t) } });
    p.state = 'executed';
    loop.nextCheckAt = t;
  } else {
    loop.nextCheckAt = t;
  }
}

let policiesRef: CareLoopPolicies | null = null;
function policyRecheck(loop: SimLoop, world: PatientWorld): number {
  return policyFor(policiesRef!, loop.row.kind, qualifiersFor(loop, world)).recheckEveryHours;
}

function contactPatient(world: PatientWorld, t: number, cp: Counterparts) {
  const script = cp.patients[world.key];
  log(world, t, null, 'patient', 'Check-in contact with Heather.');
  if (script.teachBack && script.teachBack.atHour * 60 === t) {
    world.teachBackScore = script.teachBack.score;
    log(world, t, null, 'patient', `Teach-back: explained the discharge instructions back (score ${script.teachBack.score}/3).`);
  }
  for (const loop of world.loops) {
    if (!['open', 'working', 'waiting_external'].includes(loop.row.status)) continue;
    const ask = loop.row.details.ask as { key?: string; answeredAt?: string } | undefined;
    if (!ask?.key || ask.answeredAt) continue;
    const update = script.replies[ask.key];
    if (!update) continue;
    applyEvidence(loop, world, t, { source: 'patient_report', key: `patient_said_${update}`, closes: false, update });
    attempt(loop, world, t, 'post_contact', 'ask_answered', ask.key);
    log(world, t, loop, 'patient', `Answered: ${update.replace(/_/g, ' ')}.`);
    loop.nextCheckAt = t;
  }
}

function dailyReceipt(world: PatientWorld, t: number) {
  const day = Math.floor(t / (24 * 60));
  if (day <= world.lastReceiptDay) return;
  const since = world.lastReceiptDay < 0 ? -1 : world.lastReceiptDay * 24 * 60 + 18 * 60;
  const closed = world.loops
    .filter((l) => l.row.status === 'closed_verified' && l.row.closedAt && (l.row.closedAt.getTime() - world.t0) / MIN > since && !(l.row.details.receipt as unknown))
    .map((l) => l.row);
  // De-identified: the receipt artifact carries initials only, so the text is rendered without a name.
  const text = renderPatientReceiptText(closed.map(toAgendaLoop), world.language, { firstName: null });
  world.lastReceiptDay = day;
  if (!text) return;
  for (const l of closed) patch(world.loops.find((x) => x.row.id === l.id)!, { receipt: { at: iso(world, t), status: 'sent' } });
  world.receipts.push({ t, label: label(t), text });
  const items = text.split('\n').filter((line) => line.startsWith('•')).length;
  log(world, t, null, 'heather', `Texted the daily receipt (${items} ${items === 1 ? 'item' : 'items'} done).`);
}

const VERIFIED_BY_TEXT: Record<string, string> = { ehr: 'the chart', payer: 'the payer', third_party_call: 'a call', care_team: 'the care team', teach_back: 'teach-back' };

/** A short, stable, non-identifying id (FNV-1a of the chart id). */
function shortHash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0').slice(0, 6);
}

const ROLE_EXTENSION = 'https://medcomm.ai/fhir/StructureDefinition/demo-role-key';

/** Every counterpart role key present in the bundle (a ride line exists only when the chart names one). */
function rolesInBundle(resources: FhirResource[]): Set<string> {
  const roles = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    const obj = value as Record<string, unknown>;
    if (obj.url === ROLE_EXTENSION && typeof obj.valueCode === 'string') roles.add(obj.valueCode);
    Object.values(obj).forEach(visit);
  };
  visit(resources);
  return roles;
}

function buildWorld(input: SimPatientInput, policies: CareLoopPolicies): PatientWorld {
  const facts = mapDischargeBundle(input.bundleResources);
  if (!facts.encounter.dischargeAt) throw new Error(`sim: ${input.key} has no discharge time`);
  const t0 = new Date(facts.encounter.dischargeAt).getTime();
  const specs = planCareLoops(facts, policies, input.orgConfig);
  const world: PatientWorld = {
    key: patientKeyOf(facts),
    facts,
    t0,
    language: (facts.patient.language ?? 'en').startsWith('es') ? 'es' : 'en',
    orgConfig: input.orgConfig,
    loops: [],
    eligibility: null,
    teachBackScore: null,
    events: [],
    receipts: [],
    lastReceiptDay: -1,
    handoffSeq: 0,
    roles: rolesInBundle(input.bundleResources),
  };
  specs.forEach((spec, index) => {
    const row = {
      id: `${world.key}-loop-${String(index + 1).padStart(2, '0')}`,
      patientId: `${world.key}-patient`,
      organizationId: 'demo-org',
      episodeKey: `${world.key}-episode`,
      specKey: spec.specKey,
      kind: spec.kind,
      status: 'open',
      titleKey: spec.titleKey,
      titleParams: spec.titleParams,
      owner: 'heather',
      version: 0,
      reopenCount: 0,
      patientAsks: 0,
      attempts: [],
      details: spec.details,
      closure: null,
      closedAt: null,
      createdAt: new Date(t0),
      updatedAt: new Date(t0),
      dueBy: spec.dueBy ? new Date(spec.dueBy) : null,
      nextCheckAt: new Date(spec.nextCheckAt),
      handoffActionId: null,
      dependsOnLoopId: null,
      externalRef: spec.externalRef,
      ehrEncounterId: null,
    } as unknown as CareLoop;
    world.loops.push({
      row,
      dependsOnSpecKey: spec.dependsOnSpecKey,
      nextCheckAt: Math.max(0, Math.round((new Date(spec.nextCheckAt).getTime() - t0) / MIN)),
      proposal: null,
      coordinator: null,
      requirement: spec.kind === 'followup_visit' ? { status: 'unbooked', routed: true, schedulingMode: null, appointmentAt: null } : null,
      ehr: null,
      counterpartRole: (spec.details.counterpartRole as string | undefined) ?? null,
    });
  });
  log(world, 0, null, 'heather', `Discharge read from the chart: ${specs.length} loops opened.`);
  return world;
}

export function runCareLoopSimulation(inputs: SimPatientInput[], policies: CareLoopPolicies, cp: Counterparts): CareLoopSimResult {
  policiesRef = policies;
  const worlds = inputs.map((input) => buildWorld(input, policies));
  const end = SIM_DAYS * 24 * 60;
  for (const world of worlds) {
    const contacts = new Set(cp.patients[world.key]?.contactsAtHours.map((h) => h * 60) ?? []);
    for (let t = 0; t <= end; t += TICK_MINUTES) {
      for (const loop of world.loops) {
        if (loop.coordinator?.status === 'calling' && t >= loop.coordinator.resolveAt) resolveCall(loop, world, t, cp);
        careTeamTaps(loop, world, t, cp);
      }
      if (contacts.has(t)) contactPatient(world, t, cp);
      for (const loop of world.loops) {
        if (!['open', 'working', 'waiting_external'].includes(loop.row.status) || loop.nextCheckAt > t) continue;
        // One step per loop per tick, like the worker's claim-per-pass.
        const step = decideNextLoopStep(
          { kind: loop.row.kind, status: loop.row.status, specKey: loop.row.specKey, externalRef: loop.row.externalRef as never, dueBy: loop.row.dueBy, createdAt: loop.row.createdAt, details: loop.row.details, attempts: loop.row.attempts },
          contextFor(loop, world, policies),
          new Date(world.t0 + t * MIN)
        );
        if (loop.row.status === 'open' && step.type !== 'wait' && step.type !== 'close' && step.type !== 'handoff') {
          transition(loop, world, t, 'working', { actor: { type: 'heather' } });
        }
        executeStep(step, loop, world, t, cp, policies);
      }
      if (t % (24 * 60) === 18 * 60) dailyReceipt(world, t);
    }
  }

  const patients: SimPatientResult[] = worlds.map((world) => ({
    key: world.key,
    initials: `${(world.facts.patient.firstName ?? '?')[0]}.${(world.facts.patient.lastName ?? '?')[0]}.`,
    shortId: shortHash(world.facts.encounter.externalId),
    language: world.language,
    dischargeAt: new Date(world.t0).toISOString(),
    loops: world.loops.map((l) => {
      const evidence = (l.row.details.evidence as Array<{ testMode?: boolean; mock?: boolean }> | undefined) ?? [];
      return {
        specKey: l.row.specKey,
        kind: l.row.kind,
        title: loopTitle(l.row),
        status: l.row.status,
        verifiedBy: l.row.closure?.verifiedBy ?? null,
        evidenceKey: l.row.closure?.evidenceKey ?? null,
        closedAtHour: l.row.closedAt ? Math.round(((l.row.closedAt.getTime() - world.t0) / HOUR) * 10) / 10 : null,
        patientAsks: l.row.patientAsks,
        handoffReason: (l.row.details.handoffReason as string | undefined) ?? null,
        testMode: evidence.some((e) => e.testMode),
        mockPayer: evidence.some((e) => e.mock),
      };
    }),
    receipts: world.receipts,
    events: world.events,
  }));

  const metrics = computeCareLoopMetrics(
    worlds.flatMap((world) =>
      world.loops.map((l) => ({
        id: l.row.id,
        patientId: l.row.patientId,
        kind: l.row.kind,
        status: l.row.status,
        verifiedBy: l.row.closure?.verifiedBy ?? null,
        patientAsks: l.row.patientAsks,
        oneTapApprovals: l.proposal && l.proposal.state !== 'awaiting_approval' && l.proposal.state !== 'declined' ? 1 : 0,
        createdAt: l.row.createdAt,
        closedAt: l.row.closedAt,
      }))
    )
  );
  return { patients, metrics };
}
