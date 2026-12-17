/**
 * Coordinator/navigator booking calls (FEATURE_COORDINATOR_BOOKING, 2026-09-14).
 *
 * When a patient has no follow-up scheduled and Heather has captured their
 * availability on a check-in call (record_appointment_availability →
 * coordinator_appointment_requests, status 'awaiting_call'), a placement sweep
 * dials the patient's coordinator/navigator with the clinic-call scheduler
 * persona to get the appointment booked. On a booked slot we write a
 * scheduled_appointments row (the care team's calendar) and text the patient the
 * day and time.
 *
 * This is the clinical analog of consumer-clinic-call.ts. It reuses the pure
 * pieces there (clinic-hours clamp, outcome type, transcript extraction) and the
 * shared scheduler persona/tools, but is keyed to a coordinator_appointment_
 * requests row and NEVER touches the consumer agent_goals state machine or the
 * patient touchpoint pipeline (it dials the coordinator, not the patient).
 *
 * Guardrails mirror the clinic call: ≤ 3 attempts spaced ≥ 90 min, clamped to
 * business hours, one live call per request. Everything is dark until the flag
 * is on.
 */

import { getJwtSecret } from '../../../../packages/common/src/auth';
import jwt from 'jsonwebtoken';
import { armFollowup } from '../../../../packages/triage/src/appointment-followup';
import { createLogger } from '../../../../packages/common/src/logger';
import { createVoiceClient } from '../../../../packages/transport/src/voice-client';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { coordinatorAppointmentRequestRepository } from '../../../../packages/storage/src/repositories/coordinator-appointment-request-repository';
import { followupDestinationRepository } from '../../../../packages/storage/src/repositories/followup-destination-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { transitionRequirementState } from '../../../../packages/triage/src/followup-requirement-state';
import { scheduledAppointmentRepository } from '../../../../packages/storage/src/repositories/scheduled-appointment-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { assertAutomatedContactAllowed } from '../../../../packages/storage/src/lib/outbound-dial-target';
import type {
  CoordinatorAppointmentRequest,
  FollowupRequirement,
  HeatherAction,
  Patient,
} from '../../../../packages/storage/src/db';
import {
  isThirdPartyCallKind,
  type ClinicCallBrief,
  type PharmacyCallBrief,
  type ThirdPartyCallBrief,
} from '../../../../packages/triage/src/clinic-call-prompts';
import {
  logCareLoopAction,
  logHeatherAction,
  logHeatherHandoff,
} from '../../../../packages/triage/src/heather-action-sites';
import { careLoopRepository } from '../../../../packages/storage/src/repositories/care-loop-repository';
import { applyLoopEvidence, updateLoopDetails } from '../../../../packages/triage/src/care-loop-state';
import { loopUpdateFromCallOutcome } from '../../../../packages/triage/src/care-loop-call-outcome';
import { markActionExecuted, recordActionExecutionResult } from '../../../../packages/triage/src/heather-actions';
import { heatherActionRepository } from '../../../../packages/storage/src/repositories/heather-action-repository';
import { outcomeForTwilioStatus, type ClinicCallOutcome } from './consumer-clinic-call';
import { isFeatureEnabled } from './feature-flags';
import { isOutreachOnHold } from '../../../../packages/storage/src/lib/outreach-hold';
import { officeCallWebhookBase } from './office-call-webhook-base';
import { officeCallDialOptions } from './office-line/dial-options';
import { officePhoneNavMode } from '../../../../packages/triage/src/office-line/settings';
import { parseDialNumber } from '../../../../packages/triage/src/office-line/dial-number';
import { planNextOfficeAttempt, type OfficeRetryPlan } from '../../../../packages/triage/src/office-line/retry';
import {
  nextOfficeOpenTime,
  officeHoursFromDestination,
  type OfficeHoursSpec,
} from '../../../../packages/triage/src/office-line/office-hours';

const logger = createLogger('coordinator-call');

export const COORDINATOR_CALL_MAX_ATTEMPTS = 3;
export const COORDINATOR_CALL_RETRY_GAP_MS = 90 * 60_000;

/** A never-dialed request older than this is handed to a person, not dialed. Default 5 days (covers holiday weekends). */
export function officeCallStaleAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const hours = Number(env.OFFICE_CALL_STALE_AFTER_HOURS);
  return (Number.isFinite(hours) && hours >= 24 ? hours : 120) * 3_600_000;
}
const TOKEN_PURPOSE = 'coordinator_call';

// ---------------------------------------------------------------------------
// Signed URLs for Twilio callbacks
// ---------------------------------------------------------------------------

function secret(): string {
  return getJwtSecret();
}

export function signCoordinatorCallToken(requestId: string): string {
  return jwt.sign({ rid: requestId, purpose: TOKEN_PURPOSE }, secret(), { expiresIn: '6h' });
}

export function verifyCoordinatorCallToken(token: string | undefined): string | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, secret()) as { rid?: string; purpose?: string };
    return decoded?.purpose === TOKEN_PURPOSE && decoded.rid ? decoded.rid : null;
  } catch {
    return null;
  }
}

function isTruthyToggle(raw: string | null | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

/**
 * Testing override for the business-hours clamp. True when COORDINATOR_CALL_24H is
 * set in the process env OR the `coordinator_call_24h` systemSettings row is
 * truthy. The DB path is what makes it reliable — the per-minute sweep can run in
 * a process that does not carry the env var, but every process shares the DB.
 */
async function isCoordinatorCall24h(): Promise<boolean> {
  if (isTruthyToggle(process.env.COORDINATOR_CALL_24H)) return true;
  try {
    return isTruthyToggle(await systemSettingsRepository.get('coordinator_call_24h'));
  } catch {
    return false;
  }
}

function baseUrl(): string {
  // Twilio fetches /twiml and /status over HTTPS from the API origin that serves
  // them, derived from VOICE_WS_URL (never the frontend's BASE_URL). Shared with
  // the consumer rail; see office-call-webhook-base.ts.
  return officeCallWebhookBase();
}

// ---------------------------------------------------------------------------
// Brief
// ---------------------------------------------------------------------------

/**
 * Build the scheduler-persona brief for a coordinator call. The coordinator is
 * internal to the care team, but the minimal-disclosure charter of the shared
 * persona is exactly right — Heather relays only who she is calling for and the
 * availability, never the diagnosis. `specialty` stays a generic "follow-up"
 * (the persona's forbidden-pattern guard rejects "heart failure").
 */
export function buildCoordinatorBrief(
  patient: Patient,
  request: CoordinatorAppointmentRequest,
  // ED transitions (FEATURE_ED_TRANSITIONS): the routed requirement this call
  // is booking. Absent for the HF/coordinator path, which is unchanged.
  requirement?: {
    requirementType?: string | null;
    specialty?: string | null;
    dueBy?: string | null;
    destinationLabel?: string | null;
    payerClass?: string | null;
  } | null
): ClinicCallBrief {
  const fullName = [patient.firstName, patient.lastName].filter(Boolean).join(' ').trim() || 'the patient';
  return {
    mode: 'inquire',
    userFullName: fullName,
    userDob: null,
    userPhoneForCallback: patient.phone,
    clinicName: 'the scheduling coordinator',
    providerName: null,
    // Stays generic: the persona's disclosure guard rejects clinical specialties
    // in the referral line. The ED requirement's specialty (e.g. "cardiology")
    // rides on the requirementType fact line instead, which is what the
    // scheduler actually needs to book the right clinic.
    specialty: 'follow-up',
    referringProvider: null,
    ...(requirement?.destinationLabel ? { destinationLabel: requirement.destinationLabel } : {}),
    ...(requirement?.requirementType ? { requirementType: requirement.requirementType } : {}),
    ...(requirement?.specialty ? { requirementSpecialty: requirement.specialty } : {}),
    ...(requirement?.dueBy ? { dueBy: requirement.dueBy } : {}),
    ...(requirement?.payerClass ? { payerClass: requirement.payerClass } : {}),
    availabilityWindows: request.availability ?? 'as soon as possible, any weekday',
    // The coordinator can book directly: use the booking script (read the date
    // back; live-confirmed → booked, "will book later" → offered promise).
    calleeCanBook: true,
    // So Heather resolves "this Friday" etc. herself instead of asking.
    currentDateLabel: new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
  };
}

/**
 * G6 — the brief for a pharmacy or transport call.
 *
 * `coordinator_appointment_requests.callKind` decides which persona the bridge
 * plays; everything else about the row — the attempt ladder, the business-hours
 * clamp, the demo dial guard, the Twilio plumbing — is identical, which is the
 * whole point of reusing this pipeline rather than building a second one.
 *
 * `thirdPartyBrief` is read off the request (written when the approved action
 * was executed). It already carries only a first name and the one fact the call
 * is about; nothing here adds to it, because the brief IS the disclosure
 * charter.
 */
export function buildThirdPartyBrief(
  patient: Patient,
  request: CoordinatorAppointmentRequest
): ThirdPartyCallBrief | null {
  const stored =
    request.brief && typeof request.brief === 'object' && !Array.isArray(request.brief)
      ? (request.brief as Record<string, unknown>)
      : null;
  const kind = request.callKind;
  if (!isThirdPartyCallKind(kind)) return null;

  const firstName = (patient.firstName ?? '').trim().split(' ')[0] || 'the patient';
  const currentDateLabel = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  if (kind === 'pharmacy') {
    const prescriptionName = typeof stored?.prescriptionName === 'string' ? stored.prescriptionName : null;
    if (!prescriptionName) return null;
    return {
      callKind: 'pharmacy',
      userFirstName: firstName,
      pharmacyName: typeof stored?.pharmacyName === 'string' ? stored.pharmacyName : 'the pharmacy',
      prescriptionName,
      ...(typeof stored?.barrier === 'string'
        ? { barrier: stored.barrier as PharmacyCallBrief['barrier'] }
        : {}),
      ...(typeof stored?.prescriberName === 'string' ? { prescriberName: stored.prescriberName } : {}),
      userPhoneForCallback: patient.phone,
      currentDateLabel,
    };
  }

  const str = (key: string): string | null => (typeof stored?.[key] === 'string' && (stored[key] as string).trim() ? (stored[key] as string).trim() : null);

  // Close the loop (C5.3): each errand brief is built only from what the loop
  // stored on the row — first name, one label, one place. Nothing else exists.
  if (kind === 'referral_status') {
    const officeName = str('officeName');
    const referralFrom = str('referralFrom');
    if (!officeName || !referralFrom) return null;
    return {
      callKind: 'referral_status',
      userFirstName: firstName,
      officeName,
      referralFrom,
      specialtyLabel: str('specialtyLabel'),
      requestedWindow: str('requestedWindow'),
      purpose: str('purpose') === 'attendance' ? 'attendance' : 'referral_receipt',
      appointmentLabel: str('appointmentLabel'),
      userPhoneForCallback: patient.phone,
      currentDateLabel,
    };
  }
  if (kind === 'dme') {
    const supplierName = str('supplierName');
    const itemLabel = str('itemLabel');
    if (!supplierName || !itemLabel) return null;
    return {
      callKind: 'dme',
      userFirstName: firstName,
      supplierName,
      itemLabel,
      deliveryAddress: str('deliveryAddress'),
      purpose: str('purpose') === 'delivery_confirm' ? 'delivery_confirm' : 'delivery_date',
      userPhoneForCallback: patient.phone,
      currentDateLabel,
    };
  }
  if (kind === 'home_health') {
    const agencyName = str('agencyName');
    if (!agencyName) return null;
    return {
      callKind: 'home_health',
      userFirstName: firstName,
      agencyName,
      serviceLabel: str('serviceLabel') ?? 'home nurse visits',
      dischargeDateLabel: str('dischargeDateLabel'),
      startOfCareLabel: str('startOfCareLabel'),
      purpose: str('purpose') === 'start_check' ? 'start_check' : 'intake',
      userPhoneForCallback: patient.phone,
      currentDateLabel,
    };
  }
  if (kind === 'records') {
    const officeName = str('officeName');
    const facilityLabel = str('facilityLabel');
    if (!officeName || !facilityLabel) return null;
    return {
      callKind: 'records',
      userFirstName: firstName,
      officeName,
      facilityLabel,
      dischargeDateLabel: str('dischargeDateLabel'),
      userPhoneForCallback: patient.phone,
      currentDateLabel,
    };
  }

  const destinationAddress =
    typeof stored?.destinationAddress === 'string' ? stored.destinationAddress : null;
  const timeWindow = typeof stored?.timeWindow === 'string' ? stored.timeWindow : null;
  if (!destinationAddress || !timeWindow) return null;
  return {
    callKind: 'transport',
    userFirstName: firstName,
    serviceName: typeof stored?.serviceName === 'string' ? stored.serviceName : 'the ride service',
    destinationAddress,
    timeWindow,
    ...(typeof stored?.pickupAddress === 'string' ? { pickupAddress: stored.pickupAddress } : {}),
    ...(typeof stored?.mobilityNote === 'string' ? { mobilityNote: stored.mobilityNote } : {}),
    userPhoneForCallback: patient.phone,
    currentDateLabel,
  };
}

/**
 * ED transitions: the follow-up requirement this request is working, if any.
 * Resolved by `requirementId` when routing set it, else by the requirement's
 * own `coordinatorRequestId` link (written at routing time, before booking).
 * Never throws — a lookup failure just means a brief with no requirement facts.
 */
async function loadRequirement(
  request: CoordinatorAppointmentRequest
): Promise<FollowupRequirement | undefined> {
  // Close the loop (C5.2): care-loop booking calls carry a requirement too.
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS') && !isFeatureEnabled('FEATURE_CARE_LOOPS')) return undefined;
  try {
    if (request.requirementId) {
      const byId = await followupRequirementRepository.getById(request.requirementId);
      if (byId) return byId;
    }
    return await followupRequirementRepository.findByCoordinatorRequestId(request.id);
  } catch (error) {
    logger.error('Failed to load the follow-up requirement for a coordinator call', error, {
      requestId: request.id,
    });
    return undefined;
  }
}

/** The requirement facts the brief renders (destination label + coverage class). */
async function loadRequirementBriefFacts(request: CoordinatorAppointmentRequest): Promise<{
  requirementType?: string | null;
  specialty?: string | null;
  dueBy?: string | null;
  destinationLabel?: string | null;
  payerClass?: string | null;
} | null> {
  const requirement = await loadRequirement(request);
  if (!requirement) return null;

  const routing =
    requirement.routing && typeof requirement.routing === 'object' && !Array.isArray(requirement.routing)
      ? (requirement.routing as Record<string, unknown>)
      : {};
  const routedLabel = typeof routing.destinationLabel === 'string' ? routing.destinationLabel : null;
  const payerClass =
    typeof routing.payerClass === 'string' && routing.payerClass !== 'unknown' ? routing.payerClass : null;

  let destinationLabel = routedLabel;
  if (!destinationLabel && request.destinationId) {
    destinationLabel =
      (await followupDestinationRepository.getById(request.destinationId).catch(() => undefined))?.label ??
      null;
  }

  return {
    requirementType: requirement.requirementType,
    specialty: requirement.specialty,
    dueBy: requirement.dueBy,
    destinationLabel,
    payerClass,
  };
}

// ---------------------------------------------------------------------------
// Placement (called by the sweep)
// ---------------------------------------------------------------------------

/** Dialer seam: production uses the Twilio voice client; tests inject a fake. */
export type CoordinatorCallDialer = (to: string, twimlUrl: string, statusUrl: string) => Promise<{ sid?: string }>;
let dialerOverride: CoordinatorCallDialer | null = null;
export function setCoordinatorCallDialer(dialer: CoordinatorCallDialer | null): void {
  dialerOverride = dialer;
}
async function dial(to: string, twimlUrl: string, statusUrl: string): Promise<{ sid?: string }> {
  if (dialerOverride) return dialerOverride(to, twimlUrl, statusUrl);
  const voice = createVoiceClient();
  // demo-guard: n/a dialer seam — the demo dial guard runs in
  // placeCoordinatorCallForRequest, the only caller, before attempts are spent.
  return voice.makeCall(to, twimlUrl, statusUrl, undefined, officeCallDialOptions());
}

/**
 * The office hours to clamp this request's calls to: the routed destination's
 * own stored hours when they can be read, else Mon–Fri 9–5 Eastern. Never
 * throws; a lookup failure keeps the default.
 */
async function officeHoursForRequest(request: CoordinatorAppointmentRequest): Promise<OfficeHoursSpec | undefined> {
  if (!request.destinationId) return undefined;
  const destination = await followupDestinationRepository.getById(request.destinationId).catch(() => undefined);
  return officeHoursFromDestination(destination?.availabilityHours) ?? undefined;
}

/**
 * The retry for an ending the line tracker decided (OFFICE_PHONE_NAV_MODE=on):
 * menus, hold, voicemail. Null keeps today's flat ladder (every other outcome).
 */
async function lineRetryPlan(
  request: CoordinatorAppointmentRequest,
  outcome: ClinicCallOutcome,
  now: Date
): Promise<OfficeRetryPlan | null> {
  if (!outcome.line) return null;
  return planNextOfficeAttempt({
    result: outcome.line.result,
    attempt: request.attempts ?? 1,
    maxAttempts: COORDINATOR_CALL_MAX_ATTEMPTS,
    previousResults: [],
    now,
    hours: await officeHoursForRequest(request),
  });
}

/** One care-team fallback task ('appointment'), deduped against an open one. */
/**
 * Returns the id of the pending item this call raised, or null when one was
 * already open (deduped) or the write failed. The id is what a Heather-action
 * handoff links to by ref; a deduped call raises no second handoff, which is
 * exactly the "one exception per thing that needs a human" rule.
 */
async function raiseManualBookingTask(
  patientId: string,
  description: string
): Promise<string | null> {
  try {
    const existing = await pendingItemRepository.findByPatientIdAndType(patientId, 'appointment');
    if (existing.some((i) => i.status === 'pending' || i.status === 'overdue')) return null;
    const item = await pendingItemRepository.create({
      patientId,
      itemType: 'appointment',
      description,
      status: 'pending',
      source: 'call',
      resolutionOwner: 'care_team',
      requiresPatientAction: false,
    });
    return item?.id ?? null;
  } catch (error) {
    logger.error('Failed to raise manual booking fallback task', error, { patientId });
    return null;
  }
}

/**
 * Place (or schedule) the coordinator call for one request. Called by the sweep
 * for due 'awaiting_call' / 'calling' rows. Clamps to business hours and spaces
 * retries; hands off to the care team when there is no number or attempts run out.
 */
export async function placeCoordinatorCallForRequest(
  requestId: string,
  opts?: { now?: Date }
): Promise<{ status: 'placed' | 'scheduled' | 'skipped'; message: string; scheduledFor?: Date }> {
  const now = opts?.now ?? new Date();
  const request = await coordinatorAppointmentRequestRepository.findById(requestId);
  if (!request || (request.status !== 'awaiting_call' && request.status !== 'calling')) {
    return { status: 'skipped', message: 'No active request.' };
  }
  const patient = await patientRepository.findById(request.patientId);
  if (!patient) return { status: 'skipped', message: 'Patient not found.' };

  // Stop switches (Nov 2026). An opted-out patient gets no more automated work
  // on their behalf, and "Stop all calls & texts" holds office calls exactly as
  // it holds patient calls. The hold spends no attempt and changes nothing on
  // the row, so the next pass after a resume places it normally.
  if (patient.optOutAt) {
    await coordinatorAppointmentRequestRepository.update(request.id, { status: 'cancelled' });
    logger.info('Coordinator call cancelled: the patient opted out', { requestId: request.id, patientId: patient.id });
    return { status: 'skipped', message: 'The patient opted out, so the call was cancelled.' };
  }
  if (await isOutreachOnHold()) {
    return { status: 'skipped', message: 'Outreach is on hold.' };
  }

  // A request that waited days without ever being dialed is stale: the patient's
  // situation may have moved on, and dialing a backlog of them (for instance the
  // first pass after the sweep starts running somewhere new) would call real
  // offices about old news. A person decides instead.
  if ((request.attempts ?? 0) === 0 && now.getTime() - new Date(request.createdAt).getTime() > officeCallStaleAfterMs()) {
    await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
    logger.warn('Coordinator call not placed: queued too long without a first attempt', { requestId: request.id });
    if ((await loopsForRequest(request.id)).length > 0) {
      return { status: 'skipped', message: 'Queued too long; the care loop hands it off.' };
    }
    await raiseManualBookingTask(
      patient.id,
      `Follow-up needs booking: the scheduling call was queued on ${new Date(request.createdAt).toISOString().slice(0, 10)} and never placed. Patient availability: ${request.availability ?? 'not captured'}.`
    );
    return { status: 'skipped', message: 'Queued too long without a call; handed to the care team.' };
  }

  // ED transitions: when routing chose a destination, the call goes to THAT
  // office, not the patient's own coordinator. destinationPhone is only ever
  // set by applyRoutingDecision, so the HF/coordinator path is unchanged.
  // An extension is kept apart instead of being glued onto the number.
  const dialNumber = parseDialNumber(
    request.destinationPhone ?? request.coordinatorPhone ?? patient.coordinatorPhone ?? ''
  );
  const phone = dialNumber.number;
  const loopOwned = (await loopsForRequest(request.id)).length > 0;
  if (phone && !dialNumber.dialable) {
    await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
    logger.warn('Coordinator call refused: the number on file cannot be dialed', { requestId: request.id });
    if (loopOwned) return { status: 'skipped', message: 'The number on file cannot be dialed; the care loop hands it off.' };
    await raiseManualBookingTask(
      patient.id,
      `Follow-up needs booking: the office number on file cannot be dialed. Patient availability: ${request.availability ?? 'not captured'}.`
    );
    return { status: 'skipped', message: 'The number on file cannot be dialed; handed to the care team.' };
  }
  if (!phone) {
    await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
    if (loopOwned) return { status: 'skipped', message: 'No number on file — the care loop hands it off.' };
    await raiseManualBookingTask(
      patient.id,
      `Follow-up needs booking — no coordinator number on file. Patient availability: ${request.availability ?? 'not captured'}.`
    );
    return { status: 'skipped', message: 'No coordinator number on file — handed to the care team.' };
  }

  // The contact hook. This dials a THIRD PARTY (the patient's coordinator or a
  // routed destination office) on the patient's behalf, so an admin's outreach
  // stop for the patient refuses it too. Recorded as a skip, never thrown into
  // the sweep; attempts are NOT consumed, so lifting the block resumes cleanly.
  const dialGuard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: phone,
    purpose: 'office_call',
  });
  if (!dialGuard.allowed) {
    logger.warn('Coordinator call blocked by the contact policy', {
      requestId: request.id,
      patientId: patient.id,
      reason: dialGuard.reason,
    });
    if (dialGuard.reason === 'patient_outreach_stopped') {
      // An admin stopped all outreach for this patient: the request ends here
      // instead of being re-swept every minute. Allowing outreach again does
      // not bring it back, like every other cancelled engagement.
      await coordinatorAppointmentRequestRepository.update(request.id, { status: 'cancelled' });
    }
    return {
      status: 'skipped',
      message:
        dialGuard.reason === 'patient_outreach_stopped'
          ? 'An admin stopped all outreach for this patient.'
          : dialGuard.reason === 'office_number_not_allowed'
            ? 'That number is not on the office-call allow-list (OFFICE_CALL_ALLOWED_NUMBERS).'
            : 'Destination number is not allowed for the demo organization.',
    };
  }

  const attempts = request.attempts ?? 0;
  if (attempts >= COORDINATOR_CALL_MAX_ATTEMPTS) {
    await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
    if (loopOwned) return { status: 'skipped', message: 'Unreachable — the care loop hands it off.' };
    const taskId = await raiseManualBookingTask(patient.id, `Follow-up needs booking — coordinator unreachable after ${attempts} attempts.`);
    // heather-action: handoff (kind='handoff', reason from EXCEPTION_REASONS:
    // 'booking_failed', ref_type='pending_item') — the automated booking ladder
    // is finished and a human owns the booking from here.
    if (taskId) {
      await logHeatherHandoff({
        patientId: patient.id,
        reason: 'booking_failed',
        summary: `The follow-up office could not be reached after ${attempts} scheduling attempts; the booking needs a person.`,
        refType: 'pending_item',
        refId: taskId,
        vars: { requirement: 'the follow-up', outcome: `not reached after ${attempts} attempts` },
        at: now,
      });
    }
    await recordRequirementRoutingOutcome(request, {
      kind: 'unreachable',
      attempts,
      at: now.toISOString(),
    });
    return { status: 'skipped', message: 'Coordinator unreachable — handed to the care team.' };
  }

  // Clamp to coordinator business hours (default Mon–Fri 9–5 local). Testing
  // override dials any hour, any day so the flow can be exercised outside business
  // hours — via the COORDINATOR_CALL_24H env var OR the `coordinator_call_24h`
  // systemSettings row. The DB toggle exists because the sweep can run in a
  // process that does not carry the env var; clear both to restore the clamp.
  const alwaysOpen = await isCoordinatorCall24h();
  const officeHours = await officeHoursForRequest(request);
  const target = alwaysOpen ? now : nextOfficeOpenTime(now, officeHours);
  if (!alwaysOpen && target.getTime() > now.getTime() + 60_000) {
    await coordinatorAppointmentRequestRepository.update(request.id, { scheduledFor: target });
    return { status: 'scheduled', message: 'Coordinator office closed — scheduled for next open time.', scheduledFor: target };
  }

  // G6: a pharmacy/transport row plays a different persona from the same
  // pipeline. The third-party brief is built from what the approved action
  // stored on the row; if it is incomplete we do NOT fall back to the booking
  // persona (that one carries a surname and a referral line), we stop.
  let brief: ClinicCallBrief | ThirdPartyCallBrief;
  if (isThirdPartyCallKind(request.callKind)) {
    const thirdParty = buildThirdPartyBrief(patient, request);
    if (!thirdParty) {
      logger.error('Third-party call request is missing the facts its brief needs', {
        requestId: request.id,
        callKind: request.callKind,
      });
      await coordinatorAppointmentRequestRepository.update(request.id, { status: 'cancelled' });
      return { status: 'skipped', message: 'Third-party call request is incomplete.' };
    }
    brief = thirdParty;
  } else {
    brief = buildCoordinatorBrief(patient, request, await loadRequirementBriefFacts(request));
  }
  // Phone navigation: Heather's first sentence names who she calls for ("for
  // the care team at <org>"). Off: the brief is exactly today's.
  if (officePhoneNavMode() === 'on' && patient.organizationId) {
    const { organizationRepository } = await import('../../../../packages/storage/src/repositories/organization-repository');
    const org = await organizationRepository.getById(patient.organizationId).catch(() => null);
    if (org?.name) brief = { ...brief, callerOrgName: org.name };
  }
  const nextAttempt = attempts + 1;
  // Claim this placement (compare-and-set on status, due time and attempt
  // count) and arm a retry window up front; a successful outcome clears it. The
  // last attempt's outcome and transcript are cleared, so a call that ends
  // without a report is read from ITS transcript by the status fallback, not
  // skipped because an older attempt's outcome is still on the row.
  const claimed = await coordinatorAppointmentRequestRepository.claimForPlacement(request.id, attempts, now, {
    status: 'calling',
    attempts: nextAttempt,
    coordinatorPhone: phone,
    brief: dialNumber.extension ? { ...brief, dialExtension: dialNumber.extension } : brief,
    lastAttemptAt: now,
    scheduledFor: new Date(now.getTime() + COORDINATOR_CALL_RETRY_GAP_MS),
    outcome: null,
    transcript: null,
    callSid: null,
  });
  if (!claimed) {
    return { status: 'skipped', message: 'Another pass is already placing this call.' };
  }

  const t = signCoordinatorCallToken(request.id);
  const twimlUrl = `${baseUrl()}/api/coordinator-call/twiml?t=${encodeURIComponent(t)}`;
  const statusUrl = `${baseUrl()}/api/coordinator-call/status?t=${encodeURIComponent(t)}`;
  try {
    const call = await dial(phone, twimlUrl, statusUrl);
    await coordinatorAppointmentRequestRepository.update(request.id, { callSid: call.sid ?? null });
    logger.info('Coordinator call placed', { requestId: request.id, patientId: patient.id, attempt: nextAttempt, callSid: call.sid });
    const who: string =
      (
        {
          pharmacy: 'the pharmacy',
          transport: 'the ride service',
          referral_status: 'the office',
          dme: 'the equipment supplier',
          home_health: 'the home health agency',
          records: "the doctor's office",
        } as Record<string, string>
      )[request.callKind] ?? 'the coordinator';
    return { status: 'placed', message: `Calling ${who} for ${firstNameOf(patient)}.` };
  } catch (error) {
    logger.error('Coordinator call placement failed', error, { requestId: request.id });
    // Leave it 'calling' with the retry window armed; the sweep will try again.
    return { status: 'skipped', message: 'Could not place the call — will retry.' };
  }
}

/**
 * G7 — execute the actions a navigator has approved.
 *
 * ONE TAP, NO TASK. `POST /api/heather-activity/actions/:id/approve` only
 * stamps the approval; the work happens here, on the NEXT MINUTE PASS of the
 * sweep that already exists. No new cron, and nothing executes without an
 * `approvedAt` — the repository's `setExecuted` is compare-and-set on
 * `executed_at IS NULL`, so two overlapping sweeps cannot double-dial.
 *
 * A third-party call becomes a `coordinator_appointment_requests` row with the
 * right `callKind` and the brief the proposal built, and from there it is an
 * ordinary row: same attempt ladder, same business-hours clamp, same demo dial
 * guard, placed by the same sweep. An SMS resource is sent directly.
 *
 * AN APPROVAL NEVER CREATES A PENDING ITEM. Execution failure marks the action
 * `failed` and leaves it in the navigator's queue as an approved-but-failed
 * row; it does not manufacture a task.
 */
export async function executeApprovedHeatherActions(opts?: { now?: Date }): Promise<{
  executed: number;
  failed: number;
}> {
  const edOn = isFeatureEnabled('FEATURE_ED_TRANSITIONS');
  const careLoopsOn = isFeatureEnabled('FEATURE_CARE_LOOPS');
  if (!edOn && !careLoopsOn) return { executed: 0, failed: 0 };
  const now = opts?.now ?? new Date();
  const rows = await heatherActionRepository.listApprovedUnexecuted().catch((error) => {
    logger.error('Approved-action sweep: failed to load rows', error);
    return [] as HeatherAction[];
  });

  let executed = 0;
  let failed = 0;
  for (const action of rows) {
    const execution =
      action.execution && typeof action.execution === 'object' && !Array.isArray(action.execution)
        ? (action.execution as Record<string, unknown>)
        : null;
    if (!execution) continue;

    // Close the loop (C5.2): care-loop proposals run through their own executor
    // (claim first, then work, then result; outside-MedComm steps wait on the hold).
    if (execution.type === 'care_loop') {
      if (!careLoopsOn) continue;
      const { executeCareLoopProposal } = await import('./care-loops/proposals');
      const result = await executeCareLoopProposal(action, now);
      if (result === 'executed') executed += 1;
      if (result === 'failed') failed += 1;
      continue;
    }
    if (!edOn) continue;

    try {
      const patient = await patientRepository.findById(action.patientId);
      if (!patient) {
        await markActionExecuted(action.id, 'patient_missing', 'failed', now);
        failed += 1;
        continue;
      }

      if (execution.type === 'third_party_call') {
        const callKind = execution.callKind === 'transport' ? 'transport' : 'pharmacy';
        const destinationPhone =
          typeof execution.destinationPhone === 'string' ? execution.destinationPhone : '';
        const brief =
          execution.brief && typeof execution.brief === 'object' && !Array.isArray(execution.brief)
            ? (execution.brief as Record<string, unknown>)
            : {};
        if (!destinationPhone) {
          await markActionExecuted(action.id, 'no_destination_phone', 'failed', now);
          failed += 1;
          continue;
        }
        // Claim first (compare-and-set on executed_at), then do the work, then
        // record what it produced. The claim used to come after the create, so
        // two overlapping sweeps could each create a request and both dial.
        if (!(await markActionExecuted(action.id, 'claimed', 'pending_verification', now))) continue;
        try {
          const request = await coordinatorAppointmentRequestRepository.create({
            patientId: patient.id,
            callKind,
            destinationPhone,
            // The proposal's brief facts ride on the request; the persona is
            // rendered from them at placement time.
            brief: brief as Record<string, unknown>,
            status: 'awaiting_call',
          });
          await recordActionExecutionResult(action.id, request.id, 'pending_verification');
          executed += 1;
        } catch (error) {
          logger.error('Approved-action sweep: request creation failed after the claim', error, { actionId: action.id });
          await recordActionExecutionResult(action.id, 'execution_error', 'failed').catch(() => undefined);
          failed += 1;
        }
        continue;
      }

      if (execution.type === 'sms_resource') {
        const body = typeof execution.body === 'string' ? execution.body : '';
        if (!body) {
          await markActionExecuted(action.id, 'empty_sms_body', 'failed', now);
          failed += 1;
          continue;
        }
        // Claim before sending, for the same reason: one text, never two.
        if (!(await markActionExecuted(action.id, 'claimed', 'pending_verification', now))) continue;
        // textPatient already honours opt-out and the demo dial guard.
        const sent = await textPatient(patient, `${body} Reply STOP to opt out.`).catch(() => false);
        await recordActionExecutionResult(action.id, 'sms', sent ? 'done' : 'failed');
        if (sent) executed += 1;
        else failed += 1;
        continue;
      }
    } catch (error) {
      logger.error('Approved-action sweep: execution threw', error, { actionId: action.id });
      await markActionExecuted(action.id, 'execution_error', 'failed', now).catch(() => undefined);
      failed += 1;
    }
  }

  if (executed > 0 || failed > 0) {
    logger.info('Approved Heather actions executed', {
      callflowEvent: 'ed_transitions.actions.executed',
      executed,
      failed,
    });
  }
  return { executed, failed };
}

/** Sweep entry point: place every due coordinator call. Rides the existing per-minute pass. */
export async function runCoordinatorCallSweep(opts?: { now?: Date }): Promise<{ placed: number; scheduled: number; skipped: number }> {
  if (!isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')) return { placed: 0, scheduled: 0, skipped: 0 };
  const now = opts?.now ?? new Date();

  // G7: approved actions become requests BEFORE the due scan, so a proposal
  // approved a minute ago is picked up by this same pass rather than waiting
  // for the next one. No new cron: this is the existing per-minute sweep.
  await executeApprovedHeatherActions({ now }).catch((error) =>
    logger.error('Coordinator sweep: approved-action execution failed', error)
  );

  const due = await coordinatorAppointmentRequestRepository.findDueForPlacement(now).catch((error) => {
    logger.error('Coordinator sweep: failed to load due requests', error);
    return [] as CoordinatorAppointmentRequest[];
  });
  const tally = { placed: 0, scheduled: 0, skipped: 0 };
  for (const request of due) {
    try {
      const r = await placeCoordinatorCallForRequest(request.id, { now });
      tally[r.status] += 1;
    } catch (error) {
      logger.error('Coordinator sweep: placement threw', error, { requestId: request.id });
      tally.skipped += 1;
    }
  }
  if (due.length > 0) logger.info('Coordinator call sweep ran', { ...tally, due: due.length });
  return tally;
}

// ---------------------------------------------------------------------------
// Outcome
// ---------------------------------------------------------------------------

/** Best-effort patient SMS, opt-out respected. Returns whether it sent. */
async function textPatient(patient: Patient, body: string): Promise<boolean> {
  if (!patient.phone || patient.optOutAt) return false;
  // Demo-org dial guard, reported through the existing "did not send" return.
  const demoGuard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!demoGuard.allowed) {
    logger.warn('Coordinator booking patient SMS blocked by the demo dial guard', {
      patientId: patient.id,
      reason: demoGuard.reason,
    });
    return false;
  }
  try {
    const sms = createSMSClient();
    await sms.sendSMSWithRetry({ to: patient.phone, body });
    return true;
  } catch (error) {
    logger.error('Coordinator booking patient SMS failed', error, { patientId: patient.id });
    return false;
  }
}

function firstNameOf(patient: Patient): string {
  return (patient.firstName ?? '').trim().split(' ')[0] || 'there';
}

/**
 * ED transitions: the coordinator booked it → the requirement is booked, by
 * `coordinator_call`. Through `transitionRequirementState` (the one writer);
 * best-effort, because the appointment itself is already on the calendar.
 */
/** Returns the requirement id this booking closed, or null when there was none. */
async function closeRequirementAsBooked(
  request: CoordinatorAppointmentRequest,
  scheduledAppointmentId: string | null,
  at: Date
): Promise<string | null> {
  const requirement = await loadRequirement(request);
  if (!requirement || requirement.status !== 'unbooked') return null;
  try {
    await transitionRequirementState(requirement.id, 'booked', {
      bookedBy: 'coordinator_call',
      ...(scheduledAppointmentId ? { scheduledAppointmentId } : {}),
      coordinatorRequestId: request.id,
      at,
    });
    return requirement.id;
  } catch (error) {
    logger.error('Failed to mark a follow-up requirement booked from a coordinator call', error, {
      requestId: request.id,
      requirementId: requirement.id,
    });
    return null;
  }
}

/**
 * ED transitions: record WHY the automated attempt ended on the requirement's
 * routing record, without clobbering the routing decision itself (the decision
 * is the audit trail for where we sent it; `lastOutcome` is what happened).
 * `routedAt` is preserved exactly so the requirement is not re-routed.
 */
async function recordRequirementRoutingOutcome(
  request: CoordinatorAppointmentRequest,
  lastOutcome: Record<string, unknown>
): Promise<void> {
  const requirement = await loadRequirement(request);
  if (!requirement) return;
  try {
    const routing =
      requirement.routing && typeof requirement.routing === 'object' && !Array.isArray(requirement.routing)
        ? (requirement.routing as Record<string, unknown>)
        : {};
    await followupRequirementRepository.setRouting(
      requirement.id,
      { ...routing, lastOutcome },
      requirement.routedAt ?? null
    );
  } catch (error) {
    logger.error('Failed to record the coordinator call outcome on a requirement', error, {
      requestId: request.id,
      requirementId: requirement.id,
    });
  }
}

/**
 * Resolve a machine date for a booked slot. Prefers the model's structured
 * `iso`, then falls back to parsing the human label (`when`, e.g.
 * "Tue Sep 1 2026 10:15 AM"). Rejects anything that resolves to before today —
 * a booking is a future event, so a past date is almost certainly a misparse of
 * a partial label ("Friday 10 AM"). Returns null when nothing usable is found;
 * the caller keeps the booking on record but flags the care team so reminders
 * (which key off `confirmedDate`) don't silently never fire.
 */
function resolveBookedDate(now: Date, iso?: string, when?: string): Date | null {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  for (const raw of [iso, when]) {
    if (!raw) continue;
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime()) && d.getTime() >= startOfToday.getTime()) return d;
  }
  return null;
}

/**
 * G6 — what a pharmacy or transport call leaves behind.
 *
 * A ride that the service confirmed is `booked`; a pharmacy call is
 * `confirmed`, carrying WHAT HEATHER FOUND — "a generic is available at the
 * counter price", "back in stock Thursday", "the prescriber needs to send a
 * prior authorization". That sentence is the "found the alternative" line the
 * episode renders, so it is built here from the model's own `nextStep` /
 * `summary` only after the PHI guard at the writer has had its say: the writer
 * refuses names, phone numbers and DOB-shaped strings, and a refused
 * non-handoff action is logged and dropped rather than thrown, so an
 * over-chatty third party can never break the call teardown.
 */
async function recordThirdPartyCallOutcome(
  request: CoordinatorAppointmentRequest,
  patient: Patient,
  outcome: ClinicCallOutcome,
  now: Date
): Promise<void> {
  const isRide = request.callKind === 'transport';
  const booked = outcome.booked?.when ? outcome.booked : null;

  await coordinatorAppointmentRequestRepository.update(request.id, {
    status: isRide && booked ? 'booked' : 'offered',
    ...(booked ? { bookedSlotLabel: booked.when } : {}),
  });

  if (isRide) {
    // heather-action: booked (the ride). The pickup time itself is the
    // service's own words and stays on the request row; the ledger records
    // that a ride exists and points at the request that holds the detail.
    await logHeatherAction({
      patientId: patient.id,
      at: now,
      kind: booked ? 'booked' : 'confirmed',
      summary: booked
        ? 'Called the ride service and booked transport to the follow-up visit.'
        : 'Called the ride service; no ride was booked on this call.',
      refType: 'coordinator_request',
      refId: request.id,
      outcome: booked ? 'done' : 'pending_verification',
      verification: booked
        ? 'ride service confirmed the pickup on the call'
        : 'ride service reached but nothing confirmed',
    });
    return;
  }

  // Pharmacy: the value of the call IS what she found out, so it is the
  // summary. Truncated, because a third party's words are unbounded.
  const found = (outcome.nextStep ?? outcome.summary ?? '').trim();
  await logHeatherAction({
    patientId: patient.id,
    at: now,
    kind: 'confirmed',
    summary: found
      ? `Called the pharmacy about the prescription. What they said: ${found.slice(0, 240)}`
      : 'Called the pharmacy about the prescription; nothing conclusive was offered.',
    refType: 'coordinator_request',
    refId: request.id,
    outcome: found ? 'done' : 'pending_verification',
    verification: 'pharmacy reached on a recorded call',
  });
}

/**
 * G6 — the ladder ran out on a third-party call. Same shape as the booking
 * path: one care-team task, ONE handoff linked to it, and never a second
 * automated attempt.
 */
async function handleThirdPartyCallExhausted(
  request: CoordinatorAppointmentRequest,
  patient: Patient,
  outcome: ClinicCallOutcome,
  attempts: number,
  now: Date
): Promise<void> {
  await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
  const what =
    request.callKind === 'pharmacy'
      ? 'Pharmacy could not be reached about a prescription the patient has not picked up'
      : 'Ride service could not be reached to book transport to the follow-up visit';
  const taskId = await raiseManualBookingTask(
    patient.id,
    `${what} after ${attempts} attempts. ${outcome.summary ?? ''}`.trim()
  );
  if (taskId) {
    await logHeatherHandoff({
      patientId: patient.id,
      reason: 'booking_failed',
      summary:
        request.callKind === 'pharmacy'
          ? `The pharmacy could not be reached after ${attempts} attempts, so the medication barrier needs a person.`
          : `The ride service could not be reached after ${attempts} attempts, so the transport needs a person.`,
      refType: 'pending_item',
      refId: taskId,
      vars: {
        requirement: request.callKind === 'pharmacy' ? 'the prescription' : 'the ride',
        outcome: `not reached after ${attempts} attempts`,
      },
      at: now,
    });
  }
}

/** Close the loop: the care loops that own this request (empty = not a loop call). */
async function loopsForRequest(requestId: string) {
  if (!isFeatureEnabled('FEATURE_CARE_LOOPS')) return [];
  return careLoopRepository.listByCoordinatorRequest(requestId).catch(() => []);
}

/**
 * Close the loop (C5.3): apply a finished call to the loops that placed it —
 * through the one writer (updateLoopDetails + applyLoopEvidence), never
 * directly — and write ONE templated ledger line per loop. Also folds a PCP
 * booking call's records answer into the patient's open records loop. Never
 * throws into call teardown.
 */
async function applyCallOutcomeToCareLoops(
  request: CoordinatorAppointmentRequest,
  outcome: ClinicCallOutcome,
  now: Date
): Promise<void> {
  if (!isFeatureEnabled('FEATURE_CARE_LOOPS')) return;
  try {
    const stored =
      request.brief && typeof request.brief === 'object' && !Array.isArray(request.brief)
        ? (request.brief as Record<string, unknown>)
        : {};
    const purpose = typeof stored.purpose === 'string' ? stored.purpose : null;
    const loops = await careLoopRepository.listByCoordinatorRequest(request.id);
    // A booking call to the PCP may also answer "do you have the summary?".
    if (typeof outcome.recordsReceived === 'boolean' && request.callKind === 'booking') {
      const open = (await careLoopRepository.listByPatient(request.patientId)).filter(
        (l) => l.kind === 'records_to_pcp' && ['open', 'working', 'waiting_external'].includes(l.status)
      );
      loops.push(...open.filter((l) => !loops.some((x) => x.id === l.id)));
    }
    for (const loop of loops) {
      const update = loopUpdateFromCallOutcome({ loopKind: loop.kind, callKind: request.callKind, purpose, findings: outcome, at: now });
      if (!update) continue;
      if (update.patch) await updateLoopDetails({ loopId: loop.id, patch: update.patch, at: now });
      if (update.evidence) {
        await applyLoopEvidence({
          loopId: loop.id,
          evidence: { source: 'third_party_call', key: update.evidence.key, closes: update.evidence.closes, refType: 'coordinator_request', refId: request.id, at: now },
        });
      }
      if (update.requirementAttendance && loop.followupRequirementId) {
        await transitionRequirementState(loop.followupRequirementId, update.requirementAttendance, { at: now }).catch(() => undefined);
      }
      void logCareLoopAction({
        patientId: loop.patientId,
        loopId: loop.id,
        at: now,
        kind: update.evidence?.closes ? 'verified' : 'confirmed',
        summary: update.summary,
        outcome: update.evidence?.closes ? 'verified' : 'done',
        verification: 'counterpart reached on a recorded call',
      });
    }
  } catch (error) {
    logger.error('Failed to apply a call outcome to care loops', error, { requestId: request.id });
  }
}

/**
 * Record the outcome of a coordinator call and drive the request:
 *   booked → scheduled_appointments row (calendar) + patient confirmation SMS
 *   offered / reached-nothing → care-team task to confirm and book
 *   not reached → retry ladder, then hand to the care team
 */
export async function handleCoordinatorCallOutcome(
  requestId: string,
  outcome: ClinicCallOutcome,
  opts?: { now?: Date; transcript?: string }
): Promise<void> {
  const now = opts?.now ?? new Date();
  const request = await coordinatorAppointmentRequestRepository.findById(requestId);
  if (!request) return;
  if (request.status === 'booked') return; // idempotent
  const patient = await patientRepository.findById(request.patientId);
  if (!patient) return;

  await coordinatorAppointmentRequestRepository.update(request.id, {
    outcome: outcome as unknown as Record<string, unknown>,
    transcript: opts?.transcript ?? request.transcript,
  });

  const reachedHuman = outcome.reached === 'human';
  // Close the loop: a request placed by a care loop is followed up by the loop's
  // ladder (which hands off through the care-loop helpers), so it never raises a
  // second pending item or ED handoff here.
  const loopOwned = (await loopsForRequest(request.id)).length > 0;

  // G6: a pharmacy or transport call shares the retry ladder above and below,
  // but neither books an appointment, so it never reaches the booking path.
  if (isThirdPartyCallKind(request.callKind)) {
    const attempts = request.attempts ?? 0;
    if (!reachedHuman) {
      const linePlan = await lineRetryPlan(request, outcome, now);
      if (linePlan ? linePlan.retry : attempts < COORDINATOR_CALL_MAX_ATTEMPTS && outcome.reached !== 'wrong_number') {
        const retryAt = linePlan?.retry
          ? linePlan.at
          : nextOfficeOpenTime(new Date(now.getTime() + COORDINATOR_CALL_RETRY_GAP_MS), await officeHoursForRequest(request));
        await coordinatorAppointmentRequestRepository.update(request.id, {
          status: 'calling',
          scheduledFor: retryAt,
        });
        return;
      }
      if (loopOwned) {
        await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
        return;
      }
      await handleThirdPartyCallExhausted(request, patient, outcome, attempts, now);
      return;
    }
    if (loopOwned) {
      await coordinatorAppointmentRequestRepository.update(request.id, {
        status: request.callKind === 'transport' && outcome.booked?.when ? 'booked' : 'offered',
        ...(outcome.booked?.when ? { bookedSlotLabel: outcome.booked.when } : {}),
      });
      await applyCallOutcomeToCareLoops(request, outcome, now);
      return;
    }
    await recordThirdPartyCallOutcome(request, patient, outcome, now);
    return;
  }

  if (!reachedHuman) {
    const attempts = request.attempts ?? 0;
    const linePlan = await lineRetryPlan(request, outcome, now);
    if (linePlan ? linePlan.retry : attempts < COORDINATOR_CALL_MAX_ATTEMPTS && outcome.reached !== 'wrong_number') {
      const retryAt = linePlan?.retry
        ? linePlan.at
        : nextOfficeOpenTime(new Date(now.getTime() + COORDINATOR_CALL_RETRY_GAP_MS), await officeHoursForRequest(request));
      await coordinatorAppointmentRequestRepository.update(request.id, { status: 'calling', scheduledFor: retryAt });
      logger.info('Coordinator call retry scheduled', { requestId: request.id, retryAt: retryAt.toISOString() });
      return;
    }
    await coordinatorAppointmentRequestRepository.update(request.id, { status: 'unreachable' });
    if (loopOwned) return; // the care loop's ladder hands this off
    const taskId = await raiseManualBookingTask(patient.id, `Follow-up needs booking — coordinator not reached. ${outcome.summary ?? ''}`.trim());
    // heather-action: handoff (kind='handoff', reason from EXCEPTION_REASONS:
    // 'booking_failed', ref_type='pending_item'). The clinic's own words
    // (outcome.summary) are deliberately NOT copied into the ledger: they are
    // unbounded third-party free text and may name a person or a number, which
    // the writer refuses. The pending item keeps them; the ledger states the
    // shape of the failure only.
    if (taskId) {
      await logHeatherHandoff({
        patientId: patient.id,
        reason: 'booking_failed',
        summary: `The scheduling call ended without a booking (${outcome.reached ?? 'not reached'}); the booking needs a person.`,
        refType: 'pending_item',
        refId: taskId,
        vars: {
          requirement: 'the follow-up',
          outcome: String(outcome.reached ?? 'not reached'),
        },
        at: now,
      });
    }
    await recordRequirementRoutingOutcome(request, {
      kind: 'unreachable',
      attempts,
      reached: outcome.reached,
      summary: outcome.summary ?? null,
      at: now.toISOString(),
    });
    return;
  }

  const booked = outcome.booked;
  if (booked?.when) {
    const confirmedDate = resolveBookedDate(now, booked.iso, booked.when);
    let scheduledAppointmentId: string | null = null;
    try {
      const created = await scheduledAppointmentRepository.create({
        patientId: patient.id,
        appointmentType: 'follow_up_visit',
        confirmedDate: confirmedDate ?? undefined,
        provider: booked.provider ?? null,
        location: booked.location ?? null,
        reason: 'Booked by the care coordinator on a Heather scheduling call',
        patientConfirmed: true,
        status: 'confirmed',
        source: 'ai_detected',
        createdAt: now,
        updatedAt: now,
      });
      scheduledAppointmentId = created.id;
    } catch (error) {
      logger.error('Failed to write scheduled appointment from coordinator booking', error, { requestId: request.id });
    }

    const confirmationText =
      `Hi ${firstNameOf(patient)}, it's Heather 💙 Good news — your follow-up appointment is booked for ${booked.when}` +
      `${booked.location ? ` at ${booked.location}` : ''}. I'll remind you as it gets closer. Reply STOP to opt out.`;
    const notified = await textPatient(patient, confirmationText);

    // Start the follow-up loop (reminders → attendance → closed loop) with this
    // text recorded as its confirmation, so the sweep doesn't confirm it twice.
    // No-op unless FEATURE_APPOINTMENT_FOLLOWUP; never fails the booking.
    if (scheduledAppointmentId && confirmedDate) {
      await armFollowup({
        patientId: patient.id,
        sourceType: 'scheduled_appointment',
        sourceId: scheduledAppointmentId,
        appointmentAt: confirmedDate,
        appointmentType: 'follow_up_visit',
        provider: booked.provider ?? null,
        location: booked.location ?? null,
        confirmationAlreadySent: notified ? { at: now, body: confirmationText } : undefined,
        now,
      }).catch((error) => logger.error('Failed to arm appointment follow-up', error, { requestId: request.id }));
    }

    await coordinatorAppointmentRequestRepository.update(request.id, {
      status: 'booked',
      bookedSlotIso: confirmedDate ?? undefined,
      bookedSlotLabel: booked.when,
      scheduledAppointmentId,
      notifiedPatientAt: notified ? now : undefined,
    });

    // ED transitions: close the requirement this call was booking. The state
    // machine is the only writer; a failure here never un-books the request.
    // heather-action: booked (kind='booked', ref_type='followup_requirement')
    const bookedRequirement = await closeRequirementAsBooked(request, scheduledAppointmentId, now);
    // The slot label is the clinic's own words and is not copied in: the
    // ledger records that a booking exists and points at the appointment row
    // that holds the date, which is what the episode renders.
    await logHeatherAction({
      patientId: patient.id,
      at: now,
      kind: 'booked',
      summary: 'Booked the follow-up appointment on a scheduling call with the office.',
      ...(bookedRequirement
        ? { refType: 'followup_requirement' as const, refId: bookedRequirement }
        : { refType: 'coordinator_request' as const, refId: request.id }),
      outcome: confirmedDate ? 'done' : 'pending_verification',
      verification: confirmedDate
        ? 'appointment row written and the patient was texted the day and time'
        : 'appointment recorded without a resolved calendar date',
    });
    logger.info('Coordinator booked appointment', { requestId: request.id, patientId: patient.id, when: booked.when, hasDate: Boolean(confirmedDate), notified });
    await applyCallOutcomeToCareLoops(request, outcome, now);

    // Booked, but we couldn't resolve a calendar date — reminders/upcoming views
    // key off confirmedDate, so flag the care team to add it rather than let the
    // appointment sit invisible and never remind the patient.
    if (!confirmedDate) {
      await raiseManualBookingTask(
        patient.id,
        `Follow-up booked for "${booked.when}"${booked.location ? ` at ${booked.location}` : ''} but no calendar date could be resolved — add the date so reminders fire.`
      );
    }
    return;
  }

  // Reached a human, slots offered or nothing concrete → let the care team close it.
  const offered = outcome.offeredSlots ?? [];
  await coordinatorAppointmentRequestRepository.update(request.id, { status: 'offered' });
  await applyCallOutcomeToCareLoops(request, outcome, now);
  if (loopOwned) return; // the care loop's ladder hands 'offered, not booked' to a person
  await raiseManualBookingTask(
    patient.id,
    offered.length > 0
      ? `Coordinator offered slots — confirm & book: ${offered.map((s) => s.when).join('; ')}.${outcome.nextStep ? ` ${outcome.nextStep}` : ''}`.trim()
      : `Coordinator reached, no slot booked. ${outcome.nextStep ?? outcome.summary ?? ''}`.trim()
  );
}

/**
 * Twilio call-status callback → finalize (transcript extraction) or drive the
 * retry ladder when the bridge ended without reporting an outcome. A safety net:
 * the normal path is report_call_outcome from the bridge.
 */
export async function handleCoordinatorCallStatus(
  requestId: string,
  callStatus: string,
  opts?: { now?: Date }
): Promise<void> {
  const request = await coordinatorAppointmentRequestRepository.findById(requestId);
  if (!request) return;
  // Terminal already, or the bridge already reported this attempt's outcome.
  if (['booked', 'unreachable', 'offered', 'cancelled'].includes(request.status)) return;
  const status = callStatus.toLowerCase();
  const now = opts?.now ?? new Date();

  if (['busy', 'no-answer', 'failed', 'canceled'].includes(status)) {
    await handleCoordinatorCallOutcome(requestId, outcomeForTwilioStatus(status), { now });
    return;
  }

  if (status === 'completed') {
    if (request.outcome) return; // bridge already reported via report_call_outcome
    const transcript = request.transcript ?? '';
    let outcome: ClinicCallOutcome;
    try {
      const { extractOutcomeFromTranscript } = await import('./consumer-clinic-call');
      const { createOpenAIClient } = await import('../../../../packages/models/src/openai-client');
      outcome = await extractOutcomeFromTranscript(createOpenAIClient('clinic_call_outcome'), transcript);
    } catch (error) {
      logger.error('Coordinator call transcript extraction failed', error, { requestId });
      outcome = {
        reached: transcript ? 'human' : 'no_answer',
        summary: 'The call ended.',
        nextStep: 'Review.',
        source: 'transcript_extraction',
      };
    }
    await handleCoordinatorCallOutcome(requestId, outcome, { now, transcript });
  }
}
