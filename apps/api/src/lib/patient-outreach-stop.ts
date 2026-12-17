/**
 * Stop all outreach for one patient (admin only, no flag; migration 0123).
 *
 * An admin presses "Stop all outreach" on the patient profile or in Admin →
 * Protocol controls, and every call, text and planned contact for that patient
 * ends and stays ended until an admin presses "Allow outreach again".
 *
 * Order:
 *   a. load the patient; 404 when missing
 *   b. OPEN THE STOP FIRST. From that moment every automated call and text for
 *      the patient (or a caregiver or clinic on their behalf) is refused at
 *      send time by assertAutomatedContactAllowed, and nothing new can be
 *      scheduled for them (assertPatientOutreachSchedulable), so a sweep
 *      running alongside cannot slip one through while (c) runs. A second
 *      press finds the open stop and cancels whatever was added since.
 *   c. cancel every active and paused protocol, ad-hoc included, with all
 *      their pending touchpoints, in one transaction (the same cancelAll the
 *      bulk controls and Restart journey use)
 *   d. close the planned contact that lives outside protocols, each through
 *      its own writer: open appointment follow-up loops (their reminders and
 *      attendance call), care loops, coordinator calls to clinics on the
 *      patient's behalf, campaign interventions, and this process's near-term
 *      callback timer
 *   e. record what was cancelled on the stop row; log ids and counts only
 *
 * Every step after (b) is best-effort: a failure is a fixed warning code and
 * never lifts the stop, because the send-time check still holds.
 *
 * Open escalation verification loops are left to their own sweep: a stopped
 * patient gets no callback, and the one care-team item asks a person to
 * confirm the plan (escalation-verification.ts, as for an opt-out).
 *
 * Not touched: alerts, care-team tasks, transcripts, messages and the chart.
 * Not blocked: clinician escalation pages, Heather's replies when the patient
 * texts in, and calls the patient places (the global hold's exemptions).
 *
 * "Allow outreach again" closes the stop. Nothing that was cancelled comes
 * back: an admin assigns a protocol or restarts the journey to start again.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import type {
  Patient,
  PatientOutreachStop,
  PatientOutreachStopClosedCounts,
  PatientProtocol,
} from '../../../../packages/storage/src/schema';

const logger = createLogger('patient-outreach-stop');

export const OUTREACH_STOP_CONFIRMATION = 'STOP';
export const OUTREACH_STOP_CANCEL_REASON = 'outreach_stopped_by_admin';
export const OUTREACH_STOP_REASON_MAX = 500;

/** Fixed warning codes; never free text. */
export type OutreachStopWarning =
  | 'cancel_protocols_failed'
  | 'appointment_followups_failed'
  | 'care_loops_failed'
  | 'coordinator_requests_failed'
  | 'campaigns_failed'
  | 'callback_timer_failed'
  | 'record_results_failed';

export interface OutreachStopActor {
  userId?: string | null;
  name?: string | null;
}

/** Every side effect, injectable for tests. Defaults are the real repositories. */
export interface OutreachStopDeps {
  findPatient(patientId: string): Promise<Patient | undefined>;
  openStop(input: {
    patientId: string;
    stoppedByUserId: string | null;
    stoppedByName: string | null;
    reason: string | null;
    now: Date;
  }): Promise<{ stop: PatientOutreachStop; created: boolean }>;
  findOpenStop(patientId: string): Promise<PatientOutreachStop | null>;
  listProtocols(patientId: string): Promise<PatientProtocol[]>;
  cancelProtocols(
    reason: string,
    protocolIds: string[]
  ): Promise<{ ids: string[]; touchpointsCancelled: number }>;
  /** Open appointment follow-up loops → cancelled (appointment-followup.ts). */
  cancelAppointmentFollowups(patientId: string, now: Date): Promise<number>;
  /** Workable or handed-off care loops → cancelled (care-loop-state.ts). */
  cancelCareLoops(patientId: string, actorUserId: string | null, now: Date): Promise<number>;
  /** Coordinator calls the sweep could still place → cancelled. */
  cancelCoordinatorRequests(patientId: string): Promise<number>;
  /** Active/paused campaigns → stopped; their pending interventions → cancelled. */
  stopCampaigns(patientId: string): Promise<{ campaigns: number; interventions: number }>;
  /** This process's in-memory near-term callback timer, if one is armed. */
  cancelCallbackTimer(patientId: string): void;
  recordResults(
    stopId: string,
    results: {
      cancelledProtocolIds: string[];
      closedCounts: PatientOutreachStopClosedCounts;
      warnings: string[];
      now: Date;
    }
  ): Promise<void>;
  closeStop(
    patientId: string,
    input: { resumedByUserId: string | null; resumedByName: string | null; resumeReason: string | null; now: Date }
  ): Promise<PatientOutreachStop | null>;
}

async function loadDefaultDeps(): Promise<OutreachStopDeps> {
  const [
    { patientRepository },
    { patientProtocolRepository },
    { patientOutreachStopRepository },
    { cancelFollowupsForOutreachStop },
    { cancelLoopsForOutreachStop },
    { coordinatorAppointmentRequestRepository },
    { patientCampaignRepository },
    { cancelNearTermOutboundCall },
  ] = await Promise.all([
    import('../../../../packages/storage/src/repositories/patient-repository'),
    import('../../../../packages/storage/src/repositories/patient-protocol-repository'),
    import('../../../../packages/storage/src/repositories/patient-outreach-stop-repository'),
    import('../../../../packages/triage/src/appointment-followup'),
    import('../../../../packages/triage/src/care-loop-state'),
    import('../../../../packages/storage/src/repositories/coordinator-appointment-request-repository'),
    import('../../../../packages/storage/src/repositories/patient-campaign-repository'),
    import('../../../../packages/scheduler/src/near-term-patient-callback'),
  ]);
  return {
    findPatient: (id) => patientRepository.findById(id),
    openStop: (input) => patientOutreachStopRepository.openStop(input),
    findOpenStop: (id) => patientOutreachStopRepository.findOpen(id),
    listProtocols: (id) => patientProtocolRepository.findByPatientId(id),
    cancelProtocols: (reason, protocolIds) => patientProtocolRepository.cancelAll(reason, { protocolIds }),
    cancelAppointmentFollowups: (id, now) => cancelFollowupsForOutreachStop(id, now),
    cancelCareLoops: (id, userId, now) =>
      cancelLoopsForOutreachStop({ patientId: id, actor: { type: 'care_team', userId }, at: now }),
    cancelCoordinatorRequests: (id) => coordinatorAppointmentRequestRepository.cancelOpenForPatient(id),
    stopCampaigns: (id) => patientCampaignRepository.stopAllForPatient(id),
    cancelCallbackTimer: (id) => cancelNearTermOutboundCall(id),
    recordResults: (id, results) => patientOutreachStopRepository.recordStopResults(id, results),
    closeStop: (id, input) => patientOutreachStopRepository.closeStop(id, input),
  };
}

export interface OutreachStopResult {
  status: number;
  body: Record<string, unknown>;
}

/** What the profile and the admin list show about a stop. No patient text. */
export interface OutreachStopView {
  id: string;
  stoppedAt: string;
  stoppedByName: string | null;
  reason: string | null;
  cancelledProtocols: number;
  closedCounts: PatientOutreachStopClosedCounts;
  resumedAt: string | null;
  resumedByName: string | null;
}

export function toOutreachStopView(stop: PatientOutreachStop): OutreachStopView {
  return {
    id: stop.id,
    stoppedAt: new Date(stop.stoppedAt).toISOString(),
    stoppedByName: stop.stoppedByName ?? null,
    reason: stop.reason ?? null,
    cancelledProtocols: Array.isArray(stop.cancelledProtocolIds) ? stop.cancelledProtocolIds.length : 0,
    closedCounts: stop.closedCounts ?? {},
    resumedAt: stop.resumedAt ? new Date(stop.resumedAt).toISOString() : null,
    resumedByName: stop.resumedByName ?? null,
  };
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** The trimmed reason, capped; empty becomes null. */
export function normalizeOutreachStopReason(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, OUTREACH_STOP_REASON_MAX) : null;
}

function actorName(actor: OutreachStopActor): string | null {
  return actor.name ? actor.name.slice(0, 150) : null;
}

export async function stopPatientOutreach(
  input: { patientId: string; actor: OutreachStopActor; reason?: string | null; now?: Date },
  injected?: OutreachStopDeps
): Promise<OutreachStopResult> {
  const deps = injected ?? (await loadDefaultDeps());
  const { patientId, actor } = input;
  const now = input.now ?? new Date();
  const reason = normalizeOutreachStopReason(input.reason);

  // a. The patient.
  const patient = await deps.findPatient(patientId);
  if (!patient) {
    return { status: 404, body: { error: 'Patient not found' } };
  }

  // b. The stop, before anything is cancelled. A failure here is a 500 with
  // nothing changed: outreach is not stopped, and the admin is told so.
  const { stop, created } = await deps.openStop({
    patientId,
    stoppedByUserId: actor.userId ?? null,
    stoppedByName: actorName(actor),
    reason,
    now,
  });

  const warnings = new Set<OutreachStopWarning>();

  // c. Every active and paused protocol, ad-hoc included, with its pending
  // touchpoints. On a second press this picks up anything added since.
  let cancelledProtocolIds: string[] = [];
  let touchpointsCancelled = 0;
  try {
    const live = (await deps.listProtocols(patientId))
      .filter((p) => p.status === 'active' || p.status === 'paused')
      .map((p) => p.id);
    if (live.length > 0) {
      const result = await deps.cancelProtocols(OUTREACH_STOP_CANCEL_REASON, live);
      cancelledProtocolIds = result.ids;
      touchpointsCancelled = result.touchpointsCancelled;
    }
  } catch (error) {
    warnings.add('cancel_protocols_failed');
    logger.error('Outreach stop: cancelling protocols failed', { patientId, error: errorCode(error) });
  }

  const closedCounts: PatientOutreachStopClosedCounts = { touchpoints: touchpointsCancelled };

  // d. Planned contact outside protocols, each through its own writer.
  const closeStep = async (
    warning: OutreachStopWarning,
    run: () => Promise<void> | void
  ): Promise<void> => {
    try {
      await run();
    } catch (error) {
      warnings.add(warning);
      logger.error('Outreach stop: a cancel step failed', { patientId, step: warning, error: errorCode(error) });
    }
  };
  await closeStep('appointment_followups_failed', async () => {
    closedCounts.appointmentFollowups = await deps.cancelAppointmentFollowups(patientId, now);
  });
  await closeStep('care_loops_failed', async () => {
    closedCounts.careLoops = await deps.cancelCareLoops(patientId, actor.userId ?? null, now);
  });
  await closeStep('coordinator_requests_failed', async () => {
    closedCounts.coordinatorRequests = await deps.cancelCoordinatorRequests(patientId);
  });
  await closeStep('campaigns_failed', async () => {
    closedCounts.campaignInterventions = (await deps.stopCampaigns(patientId)).interventions;
  });
  await closeStep('callback_timer_failed', () => deps.cancelCallbackTimer(patientId));

  // e. What was cancelled, on the stop row. A repeat press adds to the first.
  const allProtocolIds = created
    ? cancelledProtocolIds
    : [...new Set([...(stop.cancelledProtocolIds ?? []), ...cancelledProtocolIds])];
  const allCounts: PatientOutreachStopClosedCounts = created
    ? closedCounts
    : mergeCounts(stop.closedCounts ?? {}, closedCounts);
  const allWarnings = created ? [...warnings] : [...new Set([...(stop.warnings ?? []), ...warnings])];
  try {
    await deps.recordResults(stop.id, {
      cancelledProtocolIds: allProtocolIds,
      closedCounts: allCounts,
      warnings: allWarnings,
      now,
    });
  } catch (error) {
    warnings.add('record_results_failed');
    logger.error('Outreach stop: recording results failed', { patientId, error: errorCode(error) });
  }

  logger.warn('Patient outreach stopped', {
    callflowEvent: 'outreach.patient_stopped',
    patientId,
    userId: actor.userId ?? null,
    alreadyStopped: !created,
    cancelledProtocols: cancelledProtocolIds.length,
    closedCounts,
    warnings: [...warnings],
  });

  return {
    status: created ? 201 : 200,
    body: {
      stop: toOutreachStopView({
        ...stop,
        cancelledProtocolIds: allProtocolIds,
        closedCounts: allCounts,
        warnings: allWarnings,
      }),
      alreadyStopped: !created,
      cancelledProtocolIds,
      closedCounts,
      warnings: [...warnings],
    },
  };
}

function mergeCounts(
  a: PatientOutreachStopClosedCounts,
  b: PatientOutreachStopClosedCounts
): PatientOutreachStopClosedCounts {
  const out: PatientOutreachStopClosedCounts = { ...a };
  for (const [key, value] of Object.entries(b) as Array<[keyof PatientOutreachStopClosedCounts, number]>) {
    out[key] = (out[key] ?? 0) + (value ?? 0);
  }
  return out;
}

export async function resumePatientOutreach(
  input: { patientId: string; actor: OutreachStopActor; reason?: string | null; now?: Date },
  injected?: OutreachStopDeps
): Promise<OutreachStopResult> {
  const deps = injected ?? (await loadDefaultDeps());
  const { patientId, actor } = input;
  const now = input.now ?? new Date();

  const patient = await deps.findPatient(patientId);
  if (!patient) {
    return { status: 404, body: { error: 'Patient not found' } };
  }

  const closed = await deps.closeStop(patientId, {
    resumedByUserId: actor.userId ?? null,
    resumedByName: actorName(actor),
    resumeReason: normalizeOutreachStopReason(input.reason),
    now,
  });

  logger.warn('Patient outreach allowed again', {
    callflowEvent: 'outreach.patient_resumed',
    patientId,
    userId: actor.userId ?? null,
    wasStopped: Boolean(closed),
  });

  return {
    status: 200,
    body: { stop: null, wasStopped: Boolean(closed), resumed: closed ? toOutreachStopView(closed) : null },
  };
}

/** The open stop for the profile (null = outreach is not stopped). */
export async function getPatientOutreachStop(
  patientId: string,
  injected?: Pick<OutreachStopDeps, 'findOpenStop'>
): Promise<OutreachStopView | null> {
  const deps = injected ?? (await loadDefaultDeps());
  const stop = await deps.findOpenStop(patientId);
  return stop ? toOutreachStopView(stop) : null;
}
