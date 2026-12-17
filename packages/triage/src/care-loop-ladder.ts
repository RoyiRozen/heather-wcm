/**
 * The care loop ladder (close the loop, C5.1). Pure: decideNextLoopStep(loop,
 * ctx, now) returns the ONE next step for a loop. No DB, no clock (now is a
 * parameter), no flag reads. The worker (apps/api/src/lib/care-loops/worker.ts)
 * builds the context from reads and executes the step through existing rails.
 *
 * Rules for every kind (plan §5.2 / C5.1):
 * - Records and payers first, then third-party calls, then the patient. The
 *   patient is asked only for an Invert kind, only when every earlier rung is
 *   exhausted or the patient is the only source, and at most once per ask.
 * - At most 3 third-party call requests per loop; an unreachable counterpart
 *   or a 4th attempt hands off with the attempt-log reason.
 * - A loop past dueBy + the policy's grace with no progress hands off as
 *   `loop_overdue`.
 * - pending_result never produces a patient step (content autonomy stays
 *   gated); a final result is proposed to the ordering clinician.
 * Every step carries a short machine reason (the attempt log shows it).
 */
import type { CoordinatorCallKind, CareLoopKind, CareLoopStatus, CareLoopVerifiedBy } from '../../storage/src/schema';
import type { CareLoopPolicyRow } from './care-loop-policies';
import type { PatientLoopUpdate } from './care-loop-details';
import type { ExceptionReason } from './exceptions';
import type { CareLoopProposalAction } from './heather-actions';

export type LoopStep =
  | { type: 'record_check'; source: 'ehr' | 'payer'; check: 'ehr_resource' | 'eligibility' | 'pa_inquire'; reason: string }
  | { type: 'third_party_call'; callKind: CoordinatorCallKind; purpose: string; reason: string }
  | { type: 'propose'; action: CareLoopProposalAction; reason: string }
  | { type: 'patient_agenda'; askKey: string; urgency: 'within_24h' | 'next_contact'; reason: string }
  | { type: 'spawn_loop'; kind: CareLoopKind; specKey: string; reason: string }
  | { type: 'route'; reason: string }
  | { type: 'handoff'; exception: ExceptionReason; reason: string; item?: string; outcome?: string }
  | { type: 'close'; verifiedBy: CareLoopVerifiedBy; evidenceKey: string; reason: string }
  | { type: 'wait'; until: string; reason: string };

export interface LadderLoop {
  kind: CareLoopKind;
  status: CareLoopStatus;
  specKey: string;
  externalRef: { resourceType: string; id: string } | null;
  dueBy: Date | null;
  createdAt: Date;
  details: Record<string, any>;
  attempts: Array<{ at: string; rung: string; outcome: string; note?: string }>;
}

export interface LadderContext {
  policy: CareLoopPolicyRow;
  /** An EHR connection can re-read this loop's referenced resource. */
  ehrAvailable: boolean;
  /** Latest read of the referenced resource (this pass or the last one). */
  ehr?: { status?: string | null; dispensed?: boolean; fulfilled?: boolean; final?: boolean; checkedAt?: string } | null;
  /** Latest eligibility result for the patient (coverage_active, transport benefit). */
  eligibility?: { status: 'active' | 'inactive' | 'unavailable' | 'unknown'; checkedAt: string; transportBenefit?: boolean } | null;
  /** followup_visit: the linked followup_requirements row. */
  requirement?: {
    status: 'unbooked' | 'booked' | 'attended' | 'missed' | 'waived' | 'cancelled';
    routed: boolean;
    schedulingMode: string | null;
    appointmentAt: string | null;
    attendanceSource?: CareLoopVerifiedBy | null;
  } | null;
  /** The loop's current coordinator (third-party call) request, if any. */
  coordinator?: { status: string; callKind: CoordinatorCallKind } | null;
  /** The loop this one depends on (e.g. the PA before a stress test). */
  dependency?: { kind: CareLoopKind; status: CareLoopStatus } | null;
  /** The loop's open one-tap proposal, if any. */
  proposal?: { action: CareLoopProposalAction; state: 'awaiting_approval' | 'approved' | 'executed' | 'declined' } | null;
  /** transport: the visit the ride is for. */
  targetVisit?: { appointmentAt: string | null; status: CareLoopStatus } | null;
  /** records_to_pcp: a booking call to the PCP is already in flight (fold the question in). */
  pcpBookingPending?: boolean;
  /** Org has a ride destination / the loop has a counterpart phone. */
  canCallCounterpart: boolean;
  /** instructions_understood: best teach-back score so far (0–3). */
  teachBackBestScore?: number | null;
}

const HOUR = 3_600_000;
const MAX_THIRD_PARTY_REQUESTS = 3;
const THIRD_PARTY_RUNG = 'third_party_call';

const at = (d: Date) => d.toISOString();
const plusHours = (d: Date, h: number) => new Date(d.getTime() + h * HOUR);

function wait(now: Date, hours: number, reason: string): LoopStep {
  return { type: 'wait', until: at(plusHours(now, Math.max(hours, 0.25))), reason };
}

function thirdPartyRequests(loop: LadderLoop): number {
  return loop.attempts.filter((a) => a.rung === THIRD_PARTY_RUNG && a.outcome === 'call_requested').length;
}

function rungDone(loop: LadderLoop, rung: string): number {
  return loop.attempts.filter((a) => a.rung === rung).length;
}

/** Third-party call requests already made for one purpose (the worker notes the purpose on the attempt). */
function purposeDone(loop: LadderLoop, purpose: string): number {
  return loop.attempts.filter((a) => a.rung === THIRD_PARTY_RUNG && a.outcome === 'call_requested' && a.note === purpose).length;
}

function reported(loop: LadderLoop, ...updates: PatientLoopUpdate[]): boolean {
  const reports = (loop.details.patientReports ?? []) as Array<{ update: PatientLoopUpdate }>;
  return reports.some((r) => updates.includes(r.update));
}

function asked(loop: LadderLoop, askKey: string): boolean {
  return loop.details.ask?.key === askKey;
}

function overdue(loop: LadderLoop, ctx: LadderContext, now: Date): boolean {
  if (!loop.dueBy) return false;
  return now.getTime() > loop.dueBy.getTime() + ctx.policy.overdueGraceHours * HOUR;
}

/** Shared third-party rung: call, wait on an open request, or hand off when the ladder is spent. */
function callOrHandoff(
  loop: LadderLoop,
  ctx: LadderContext,
  now: Date,
  callKind: CoordinatorCallKind,
  purpose: string,
  item: string
): LoopStep {
  if (ctx.coordinator && ['awaiting_call', 'awaiting_availability', 'calling'].includes(ctx.coordinator.status)) {
    return wait(now, ctx.policy.recheckEveryHours, 'third_party_call_in_flight');
  }
  // A booking call that ended with slots offered but nothing booked needs a person to confirm.
  if (callKind === 'booking' && ctx.coordinator?.callKind === 'booking' && ctx.coordinator.status === 'offered') {
    return { type: 'handoff', exception: 'booking_failed', reason: 'slots_offered_not_booked', item, outcome: 'the office offered times but did not book' };
  }
  // A request is 'unreachable' only after the coordinator-call rails spent their
  // own 3 dial attempts, so the loop hands off rather than opening another request.
  if (ctx.coordinator?.status === 'unreachable') {
    return { type: 'handoff', exception: 'unreachable_after_ladder', reason: 'counterpart_unreachable', item, outcome: 'not reached after 3 call attempts' };
  }
  if (thirdPartyRequests(loop) >= MAX_THIRD_PARTY_REQUESTS) {
    return { type: 'handoff', exception: 'unreachable_after_ladder', reason: 'third_party_attempts_spent', item, outcome: `${thirdPartyRequests(loop)} call requests without an answer` };
  }
  if (!ctx.canCallCounterpart) {
    return { type: 'handoff', exception: 'no_destination_configured', reason: 'no_counterpart_to_call', item };
  }
  return { type: 'third_party_call', callKind, purpose, reason: `${purpose}_call` };
}

function decideFollowupVisit(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.label ?? 'the follow-up visit';
  if (ctx.dependency && ctx.dependency.status !== 'closed_verified') {
    if (ctx.dependency.status === 'handed_off' || ctx.dependency.status === 'waived' || ctx.dependency.status === 'cancelled') {
      return wait(now, 24, 'blocked_on_dependency_with_care_team');
    }
    return wait(now, ctx.policy.recheckEveryHours, 'blocked_on_dependency');
  }
  const req = ctx.requirement;
  if (req?.status === 'attended') {
    const source = req.attendanceSource ?? 'care_team';
    return { type: 'close', verifiedBy: source, evidenceKey: `visit_attended_${source}`, reason: 'requirement_attended' };
  }
  if (req?.status === 'waived' || req?.status === 'cancelled') {
    return { type: 'handoff', exception: 'loop_overdue', reason: 'requirement_closed_without_visit', item, outcome: req.status };
  }
  if (req?.status === 'booked') {
    const appointmentAt = req.appointmentAt ? new Date(req.appointmentAt) : null;
    if (appointmentAt && now < plusHours(appointmentAt, 4)) {
      return { type: 'wait', until: at(plusHours(appointmentAt, 4)), reason: 'booked_waiting_for_visit' };
    }
    // After the visit: EHR, then the clinic, then the patient.
    if (ctx.ehr?.fulfilled) return { type: 'close', verifiedBy: 'ehr', evidenceKey: 'ehr_visit_fulfilled', reason: 'ehr_shows_fulfilled' };
    if (reported(loop, 'attended_visit')) return { type: 'close', verifiedBy: 'patient_report', evidenceKey: 'patient_said_attended', reason: 'patient_reported_attended' };
    if (ctx.ehrAvailable && rungDone(loop, 'ehr_attendance') === 0) return { type: 'record_check', source: 'ehr', check: 'ehr_resource', reason: 'ehr_attendance' };
    if (purposeDone(loop, 'attendance') === 0 && ctx.canCallCounterpart) {
      return callOrHandoff(loop, ctx, now, 'referral_status', 'attendance', item);
    }
    if (!asked(loop, 'ask_attended_visit')) return { type: 'patient_agenda', askKey: 'ask_attended_visit', urgency: 'next_contact', reason: 'clinic_could_not_confirm_attendance' };
    return wait(now, ctx.policy.recheckEveryHours, 'waiting_on_patient_answer');
  }
  if (req?.status === 'missed') return wait(now, ctx.policy.recheckEveryHours, 'missed_rebook_in_progress');

  // Not booked yet.
  if (reported(loop, 'attended_visit')) return { type: 'close', verifiedBy: 'patient_report', evidenceKey: 'patient_said_attended', reason: 'patient_reported_attended' };
  if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'visit_not_booked_by_due_date', item, outcome: 'not booked' };
  if (req?.schedulingMode === 'referral_only') {
    return { type: 'spawn_loop', kind: 'referral_received', specKey: `referral_received:${loop.externalRef ? `${loop.externalRef.resourceType}/${loop.externalRef.id}` : loop.specKey}`, reason: 'destination_is_referral_only' };
  }
  if (req && !req.routed && !ctx.canCallCounterpart) return { type: 'route', reason: 'requirement_unrouted' };
  if (req?.schedulingMode === 'patient_calls') {
    if (!asked(loop, 'ask_book_visit')) return { type: 'patient_agenda', askKey: 'ask_book_visit', urgency: 'within_24h', reason: 'destination_takes_patient_calls_only' };
    return wait(now, ctx.policy.recheckEveryHours, 'waiting_on_patient_booking');
  }
  if (ctx.coordinator?.status === 'booked') return wait(now, 1, 'booking_recorded_waiting_for_requirement');
  return callOrHandoff(loop, ctx, now, 'booking', 'booking', item);
}

function decidePrescriptionFill(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.item ?? 'the new medicine';
  const fill = loop.details.fill ?? {};
  if (ctx.ehr?.dispensed) return { type: 'close', verifiedBy: 'ehr', evidenceKey: 'ehr_dispensed', reason: 'ehr_shows_dispensed' };
  if (fill.status === 'picked_up') return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'pharmacy_confirmed_pickup', reason: 'pharmacy_said_picked_up' };
  if (reported(loop, 'picked_up', 'has_medicine')) return { type: 'close', verifiedBy: 'patient_report', evidenceKey: 'patient_said_picked_up', reason: 'patient_reported_pickup' };
  if (fill.status === 'barrier' || fill.status === 'not_received') {
    return { type: 'handoff', exception: 'medication_access_barrier', reason: `pharmacy_${fill.status}`, item, outcome: fill.barrierKey ?? fill.status };
  }
  if (fill.status === 'ready') {
    if (!asked(loop, 'ask_picked_up')) return { type: 'patient_agenda', askKey: 'ask_picked_up', urgency: fill.criticalStart ? 'within_24h' : 'next_contact', reason: 'ready_but_not_picked_up' };
    if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'medication_access_barrier', reason: 'ready_but_not_picked_up_past_due', item, outcome: 'ready at pharmacy, not picked up' };
    return wait(now, ctx.policy.recheckEveryHours, 'waiting_on_patient_pickup');
  }
  if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'fill_unconfirmed_past_due', item, outcome: 'fill not confirmed' };
  if (ctx.ehrAvailable && rungDone(loop, 'ehr_dispense') === 0) return { type: 'record_check', source: 'ehr', check: 'ehr_resource', reason: 'ehr_dispense' };
  return callOrHandoff(loop, ctx, now, 'pharmacy', 'fill_status', item);
}

function decidePriorAuth(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.label ?? 'the prior authorization';
  const pa = loop.details.pa ?? { status: 'not_submitted' };
  switch (pa.status) {
    case 'approved':
      return { type: 'close', verifiedBy: 'payer', evidenceKey: 'pa_approved', reason: 'payer_approved' };
    case 'denied':
    case 'partial':
      return { type: 'handoff', exception: 'prior_auth_denied', reason: `payer_${pa.status}`, item, outcome: pa.denialReasonText ?? pa.status };
    case 'submitted':
    case 'pended':
    case 'error': {
      const window = ctx.policy.decisionWindowHours ?? 168;
      const submittedAt = pa.submittedAt ? new Date(pa.submittedAt) : loop.createdAt;
      if (now > plusHours(submittedAt, window)) {
        return { type: 'handoff', exception: 'payer_overdue', reason: 'no_decision_in_cms_0057_f_window', item, outcome: `no decision within ${window} hours` };
      }
      if (pa.status === 'error' && rungDone(loop, 'pa_inquire') >= ctx.policy.maxChecks) {
        return { type: 'handoff', exception: 'payer_overdue', reason: 'payer_errors', item, outcome: 'payer kept returning errors' };
      }
      return { type: 'record_check', source: 'payer', check: 'pa_inquire', reason: 'pa_inquire' };
    }
    default: {
      // not_submitted / awaiting_approval: nothing is sent without one tap.
      if (ctx.proposal?.action === 'pa_submit' && ctx.proposal.state === 'awaiting_approval') {
        if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'pa_submit_not_approved', item, outcome: 'waiting for one tap to send' };
        return wait(now, ctx.policy.recheckEveryHours, 'waiting_for_pa_submit_approval');
      }
      if (ctx.proposal?.action === 'pa_submit' && ctx.proposal.state === 'declined') {
        return { type: 'handoff', exception: 'prior_auth_denied', reason: 'care_team_declined_submission', item, outcome: 'submission declined by the care team' };
      }
      if (ctx.proposal?.action === 'pa_submit' && (ctx.proposal.state === 'approved' || ctx.proposal.state === 'executed')) {
        return wait(now, 1, 'pa_submit_executing');
      }
      return { type: 'propose', action: 'pa_submit', reason: 'packet_ready_needs_one_tap' };
    }
  }
}

function decideReferralReceived(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.place ?? 'the office';
  const referral = loop.details.referral ?? {};
  if (referral.received) return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'office_confirmed_referral', reason: 'office_has_referral' };
  if (ctx.requirement?.status === 'booked' || ctx.requirement?.status === 'attended') {
    return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'office_booked_from_referral', reason: 'appointment_exists' };
  }
  if (referral.received === false && !referral.resendProposed && ctx.proposal?.action !== 'referral_resend') {
    return { type: 'propose', action: 'referral_resend', reason: 'office_does_not_have_referral' };
  }
  if (ctx.proposal?.action === 'referral_resend' && ctx.proposal.state === 'awaiting_approval') return wait(now, ctx.policy.recheckEveryHours, 'waiting_for_resend_approval');
  if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'referral_unconfirmed_past_due', item, outcome: 'referral receipt not confirmed' };
  return callOrHandoff(loop, ctx, now, 'referral_status', 'referral_receipt', item);
}

function decideDmeDelivery(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.item ?? 'the equipment';
  const delivery = loop.details.delivery ?? {};
  if (delivery.delivered) return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'supplier_confirmed_delivery', reason: 'supplier_said_delivered' };
  if (reported(loop, 'equipment_arrived')) return { type: 'close', verifiedBy: 'patient_report', evidenceKey: 'patient_said_equipment_arrived', reason: 'patient_reported_delivery' };
  if (delivery.deliveryDate) {
    const endOfDay = new Date(`${String(delivery.deliveryDate).slice(0, 10)}T22:00:00.000Z`);
    if (now < endOfDay) return { type: 'wait', until: at(endOfDay), reason: 'waiting_for_delivery_day' };
    if (!asked(loop, 'ask_equipment_arrived')) return { type: 'patient_agenda', askKey: 'ask_equipment_arrived', urgency: 'next_contact', reason: 'delivery_day_passed' };
    if (overdue(loop, ctx, now) || now > plusHours(endOfDay, 48)) return callOrHandoff(loop, ctx, now, 'dme', 'delivery_confirm', item);
    return wait(now, ctx.policy.recheckEveryHours, 'waiting_on_patient_answer');
  }
  if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'no_delivery_date_past_due', item, outcome: 'no delivery date from the supplier' };
  return callOrHandoff(loop, ctx, now, 'dme', 'delivery_date', item);
}

function decideHomeHealthStart(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.label ?? 'home health';
  const hh = loop.details.homeHealth ?? {};
  if (hh.visitHappened) return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'agency_confirmed_start_of_care', reason: 'agency_said_visit_happened' };
  if (reported(loop, 'nurse_came')) return { type: 'close', verifiedBy: 'patient_report', evidenceKey: 'patient_said_nurse_came', reason: 'patient_reported_visit' };
  if (hh.accepted === false) return { type: 'handoff', exception: 'booking_failed', reason: 'agency_declined', item, outcome: 'agency declined the referral' };
  if (hh.startOfCareDate) {
    const afterStart = new Date(`${String(hh.startOfCareDate).slice(0, 10)}T22:00:00.000Z`);
    if (now < afterStart) return { type: 'wait', until: at(afterStart), reason: 'waiting_for_start_of_care' };
    return callOrHandoff(loop, ctx, now, 'home_health', 'start_check', item);
  }
  if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'no_start_of_care_date_past_due', item, outcome: 'no start-of-care date' };
  return callOrHandoff(loop, ctx, now, 'home_health', 'intake', item);
}

function decidePendingResult(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.label ?? 'the test result';
  const result = loop.details.result ?? {};
  if (result.reviewedAt) return { type: 'close', verifiedBy: 'care_team', evidenceKey: 'clinician_reviewed_result', reason: 'clinician_acknowledged' };
  const final = ctx.ehr?.final || result.status === 'final' || result.status === 'amended' || result.status === 'corrected';
  if (final) {
    if (ctx.proposal?.action === 'result_reviewed' && ctx.proposal.state === 'awaiting_approval') return wait(now, ctx.policy.recheckEveryHours, 'waiting_for_clinician_review');
    if (ctx.proposal?.action === 'result_reviewed' && ctx.proposal.state !== 'declined') return wait(now, 1, 'review_recorded');
    return { type: 'propose', action: 'result_reviewed', reason: 'result_final_needs_clinician_review' };
  }
  if ((result.rereads ?? 0) >= ctx.policy.maxChecks) {
    return { type: 'handoff', exception: 'loop_overdue', reason: 'result_still_pending', item, outcome: `still pending after ${result.rereads ?? 0} daily checks` };
  }
  if (!ctx.ehrAvailable) return { type: 'handoff', exception: 'loop_overdue', reason: 'no_ehr_to_reread', item, outcome: 'no EHR connection to check the result' };
  return { type: 'record_check', source: 'ehr', check: 'ehr_resource', reason: 'result_reread' };
}

function decideRecordsToPcp(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.place ?? 'the PCP office';
  const records = loop.details.records ?? {};
  if (records.received) return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'pcp_office_has_summary', reason: 'office_has_summary' };
  if (ctx.pcpBookingPending && !records.foldedIntoBooking) return wait(now, ctx.policy.recheckEveryHours, 'folded_into_pcp_booking_call');
  if (records.received === false && !records.sendProposed && ctx.proposal?.action !== 'records_send') {
    return { type: 'propose', action: 'records_send', reason: 'office_does_not_have_summary' };
  }
  if (ctx.proposal?.action === 'records_send' && ctx.proposal.state === 'awaiting_approval') return wait(now, ctx.policy.recheckEveryHours, 'waiting_for_records_send_approval');
  if (overdue(loop, ctx, now)) return { type: 'handoff', exception: 'loop_overdue', reason: 'records_unconfirmed_past_due', item, outcome: 'summary receipt not confirmed' };
  return callOrHandoff(loop, ctx, now, 'records', 'records_check', item);
}

function decideCoverageActive(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const e = ctx.eligibility;
  const checkedSinceCreate = e && new Date(e.checkedAt) >= loop.createdAt;
  if (checkedSinceCreate) {
    if (e.status === 'active') return { type: 'close', verifiedBy: 'payer', evidenceKey: 'eligibility_active', reason: 'payer_says_active' };
    if (e.status === 'inactive') {
      return { type: 'handoff', exception: 'coverage_conflict', reason: 'payer_says_inactive', item: 'insurance coverage', outcome: 'payer says inactive' };
    }
  }
  if (rungDone(loop, 'eligibility_check') >= ctx.policy.maxChecks) {
    return { type: 'handoff', exception: 'loop_overdue', reason: 'eligibility_unavailable', item: 'insurance coverage', outcome: 'payer check unavailable' };
  }
  if (checkedSinceCreate && rungDone(loop, 'eligibility_check') > 0 && now < plusHours(new Date(e.checkedAt), ctx.policy.recheckEveryHours)) {
    return { type: 'wait', until: at(plusHours(new Date(e.checkedAt), ctx.policy.recheckEveryHours)), reason: 'eligibility_unavailable_recheck' };
  }
  return { type: 'record_check', source: 'payer', check: 'eligibility', reason: 'eligibility_check' };
}

function decideTransport(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const item = loop.details.labels?.label ? `a ride to the ${loop.details.labels.label} visit` : 'a ride';
  const ride = loop.details.ride ?? {};
  if (ride.bookedAt || ride.pickupAt) return { type: 'close', verifiedBy: 'third_party_call', evidenceKey: 'ride_line_booked', reason: 'ride_booked' };
  if (reported(loop, 'has_ride')) return { type: 'close', verifiedBy: 'patient_report', evidenceKey: 'patient_said_has_ride', reason: 'patient_has_ride' };
  const visit = ctx.targetVisit;
  if (!visit?.appointmentAt) {
    if (visit && ['waived', 'cancelled', 'handed_off'].includes(visit.status)) {
      return { type: 'handoff', exception: 'loop_overdue', reason: 'visit_not_happening', item, outcome: 'the visit it serves is not booked' };
    }
    return wait(now, ctx.policy.recheckEveryHours, 'waiting_for_visit_time');
  }
  if (now > new Date(visit.appointmentAt)) return { type: 'handoff', exception: 'loop_overdue', reason: 'visit_passed_without_ride', item, outcome: 'visit time passed without a booked ride' };
  if (rungDone(loop, 'benefit_check') === 0) return { type: 'record_check', source: 'payer', check: 'eligibility', reason: 'benefit_check' };
  if (!ctx.proposal || ctx.proposal.action !== 'ride_booking') return { type: 'propose', action: 'ride_booking', reason: ctx.eligibility?.transportBenefit ? 'plan_covers_rides' : 'ride_needs_booking' };
  if (ctx.proposal.state === 'awaiting_approval') return wait(now, ctx.policy.recheckEveryHours, 'waiting_for_ride_approval');
  if (ctx.proposal.state === 'declined') return { type: 'handoff', exception: 'loop_overdue', reason: 'ride_declined_by_care_team', item, outcome: 'ride booking declined' };
  return callOrHandoff(loop, ctx, now, 'transport', 'ride_booking', item);
}

function decideInstructionsUnderstood(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  const score = ctx.teachBackBestScore;
  if (typeof score === 'number' && score >= 2) return { type: 'close', verifiedBy: 'teach_back', evidenceKey: 'teach_back_passed', reason: 'teach_back_score_2_plus' };
  if (overdue(loop, ctx, now)) {
    return typeof score === 'number'
      ? { type: 'handoff', exception: 'comprehension_gap_after_reteach', reason: 'teach_back_below_2', item: 'the discharge instructions', outcome: `best score ${score}` }
      : { type: 'handoff', exception: 'loop_overdue', reason: 'no_teach_back_yet', item: 'the discharge instructions', outcome: 'no teach-back recorded' };
  }
  return wait(now, ctx.policy.recheckEveryHours, 'teach_back_runs_in_calls');
}

export function decideNextLoopStep(loop: LadderLoop, ctx: LadderContext, now: Date): LoopStep {
  if (!['open', 'working', 'waiting_external'].includes(loop.status)) {
    return { type: 'wait', until: at(plusHours(now, 24 * 365)), reason: 'not_workable' };
  }
  // The patient said they do not need this (record_loop_update 'doesnt_need'):
  // their choice is recorded, never a verified close; only a person may waive.
  if (reported(loop, 'doesnt_need')) {
    return { type: 'handoff', exception: 'patient_declined_help', reason: 'patient_said_doesnt_need', item: loop.details.labels?.label ?? loop.details.labels?.item ?? loop.details.labels?.place };
  }
  switch (loop.kind) {
    case 'followup_visit':
      return decideFollowupVisit(loop, ctx, now);
    case 'prescription_fill':
      return decidePrescriptionFill(loop, ctx, now);
    case 'prior_auth':
      return decidePriorAuth(loop, ctx, now);
    case 'referral_received':
      return decideReferralReceived(loop, ctx, now);
    case 'dme_delivery':
      return decideDmeDelivery(loop, ctx, now);
    case 'home_health_start':
      return decideHomeHealthStart(loop, ctx, now);
    case 'pending_result':
      return decidePendingResult(loop, ctx, now);
    case 'records_to_pcp':
      return decideRecordsToPcp(loop, ctx, now);
    case 'coverage_active':
      return decideCoverageActive(loop, ctx, now);
    case 'transport':
      return decideTransport(loop, ctx, now);
    case 'instructions_understood':
      return decideInstructionsUnderstood(loop, ctx, now);
  }
}

/** The attempt-log rung a step records under (the ladder counts these). */
export function rungForStep(step: LoopStep): string {
  switch (step.type) {
    case 'third_party_call':
      return THIRD_PARTY_RUNG;
    case 'record_check':
      return step.reason; // ehr_dispense | ehr_attendance | result_reread | eligibility_check | benefit_check | pa_inquire
    default:
      return step.type;
  }
}
