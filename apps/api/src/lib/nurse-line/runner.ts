/**
 * Nurse line runner (FEATURE_NURSE_LIVE_CALLS): the ONLY writer of
 * nurse_line_calls and the only place nurse legs are dialed or ended.
 *
 *   patient answers a scheduled call  -> startNurseLine (outbound-twiml)
 *     -> row 'ringing', patient hears the intro + hold music, every nurse rings
 *   a nurse presses 1                 -> acceptNurseLeg: ringing -> connected
 *   no nurse in NURSE_LINE_HOLD_SECONDS, or every nurse leg ended
 *                                     -> fallBackToHeather: ringing -> heather,
 *                                        the patient's leg is redirected to the
 *                                        normal Heather TwiML (nurseLine=fallback)
 *   patient hangs up on hold          -> onPatientCallEnded: ringing -> patient_left
 *   voicemail picked up (AMD)         -> onMachineAnswer: ringing -> voicemail
 *
 * Every transition is a compare-and-set out of 'ringing', so whichever event
 * comes first wins and the others do nothing. Flag first: with the switch off
 * nothing here reads the database. Failures fail closed to Heather (today's
 * call), never to silence. Logs ids, counts and states only.
 */

import { recordingDisclosureForCall } from '../recording-disclosure';
import { recordingDisclosureLine } from '../../../../../packages/triage/src/recording-disclosure';
import { createLogger } from '../../../../../packages/common/src/logger';
import type { NurseLineCall } from '../../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../feature-flags';
import {
  buildNurseJoinTwiml,
  buildNurseScreenTwiml,
  buildPatientHoldTwiml,
  buildRedirectTwiml,
  callVariantAllowsNurseLine,
  conferenceNameFor,
  fallbackPathFor,
  isTerminalCallStatus,
  NURSE_ALREADY_TAKEN,
  NURSE_PATIENT_GONE,
  nurseLineHoldSeconds,
  nurseRingSeconds,
  nurseScreenLabel,
  phoneLast4,
  buildHangupTwiml,
} from './twiml';

const logger = createLogger('nurse-line');

export const NURSE_LINE_ROUTE_BASE = '/api/voice/nurse-line';

type NurseLineFinal = 'connected' | 'heather' | 'patient_left' | 'voicemail';

export interface NurseLineDeps {
  isEnabled: () => boolean;
  repo: {
    isEnabledForPatient(patientId: string): Promise<boolean>;
    openCall(input: {
      patientId: string;
      organizationId: string | null;
      patientCallSid: string;
      sessionId: string | null;
      fallbackPath: string;
    }): Promise<NurseLineCall | null>;
    findByPatientCallSid(sid: string): Promise<NurseLineCall | null>;
    recordNurseLegs(id: string, sids: string[]): Promise<void>;
    countNurseLegEnded(id: string): Promise<NurseLineCall | null>;
    leaveRinging(
      id: string,
      to: NurseLineFinal,
      extra?: { endReason?: string; connectedNurseLast4?: string | null }
    ): Promise<NurseLineCall | null>;
    markEnded(id: string): Promise<void>;
  };
  getPatient(patientId: string): Promise<{
    id: string;
    firstName?: string | null;
    lastName?: string | null;
    organizationId?: string | null;
    optOutAt?: Date | null;
  } | null | undefined>;
  getNurseNumbers(organizationId: string): Promise<Array<{ name: string; phone: string }>>;
  voice(): {
    dialStaffLeg(to: string, url: string, statusCallbackUrl: string, ringSeconds: number): Promise<{ sid: string }>;
    updateCall(callSid: string, twiml: string): Promise<void>;
    endCall(callSid: string): Promise<void>;
  };
  /**
   * Close the call's streaming session when Heather never ran on it (a nurse took
   * the call, or the patient hung up on hold); no-op when it already has an end.
   */
  closeSession(sessionId: string, endReason: 'transferred' | 'patient_hangup', endDetail: string): Promise<void>;
  baseUrl(): string;
  schedule(fn: () => void, ms: number): void;
  now(): Date;
}

function defaultBaseUrl(): string {
  const raw = process.env.BASE_URL || 'http://localhost:3000';
  const normalized = /^https?:\/\//.test(raw) ? raw : `https://${raw}`;
  return normalized.replace(/\/+$/, '');
}

let cachedDefaults: NurseLineDeps | null = null;

async function defaultDeps(): Promise<NurseLineDeps> {
  if (cachedDefaults) return cachedDefaults;
  const [
    { nurseLineRepository },
    { patientRepository },
    { systemSettingsRepository },
    { streamingSessionRepository },
    { createVoiceClient },
  ] = await Promise.all([
    import('../../../../../packages/storage/src/repositories/nurse-line-repository'),
    import('../../../../../packages/storage/src/repositories/patient-repository'),
    import('../../../../../packages/storage/src/repositories/system-settings-repository'),
    import('../../../../../packages/storage/src/repositories/streaming-session-repository'),
    import('../../../../../packages/transport/src/voice-client'),
  ]);
  let voiceClient: ReturnType<typeof createVoiceClient> | null = null;
  cachedDefaults = {
    isEnabled: () => isFeatureEnabled('FEATURE_NURSE_LIVE_CALLS'),
    repo: nurseLineRepository,
    getPatient: (id) => patientRepository.findById(id),
    getNurseNumbers: (orgId) => systemSettingsRepository.getNurseLineForOrg(orgId),
    voice: () => (voiceClient ??= createVoiceClient()),
    closeSession: async (sessionId, endReason, endDetail) => {
      const session = await streamingSessionRepository.findById(sessionId);
      if (!session || session.endReason) return;
      await streamingSessionRepository.update(sessionId, {
        status: 'completed',
        endedAt: new Date(),
        endReason,
        endDetail,
      });
    },
    baseUrl: defaultBaseUrl,
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
    },
    now: () => new Date(),
  };
  return cachedDefaults;
}

async function resolveDeps(deps?: Partial<NurseLineDeps>): Promise<NurseLineDeps> {
  if (deps && isComplete(deps)) return deps;
  return { ...(await defaultDeps()), ...(deps ?? {}) };
}

function isComplete(d: Partial<NurseLineDeps>): d is NurseLineDeps {
  return Boolean(
    d.isEnabled && d.repo && d.getPatient && d.getNurseNumbers && d.voice && d.closeSession && d.baseUrl && d.schedule && d.now
  );
}

const url = (deps: NurseLineDeps, path: string, patientCallSid: string) =>
  `${deps.baseUrl()}${NURSE_LINE_ROUTE_BASE}${path}?callSid=${encodeURIComponent(patientCallSid)}`;

/**
 * Outbound-twiml hook: returns the hold TwiML when this answered call goes to the
 * nurse line, or null for today's Heather TwiML. Never throws.
 */
export async function startNurseLine(
  input: {
    sessionId: string;
    patientId: string | null | undefined;
    patientCallSid: string | null | undefined;
    callVariant?: string | null;
    originalUrl: string;
  },
  depsIn?: Partial<NurseLineDeps>
): Promise<string | null> {
  if (depsIn?.isEnabled ? !depsIn.isEnabled() : !isFeatureEnabled('FEATURE_NURSE_LIVE_CALLS')) return null;
  if (!input.patientId || !input.patientCallSid) return null;
  if (!callVariantAllowsNurseLine(input.callVariant)) return null;
  try {
    const deps = await resolveDeps(depsIn);
    if (!(await deps.repo.isEnabledForPatient(input.patientId))) return null;
    const patient = await deps.getPatient(input.patientId);
    if (!patient || patient.optOutAt || !patient.organizationId) return null;
    const numbers = (await deps.getNurseNumbers(patient.organizationId)).filter((n) => n.phone);
    if (numbers.length === 0) {
      logger.info('Nurse line on for patient but org has no numbers; Heather takes the call', {
        callflowEvent: 'nurse_line.no_numbers',
        patientId: patient.id,
        organizationId: patient.organizationId,
      });
      return null;
    }
    const row = await deps.repo.openCall({
      patientId: patient.id,
      organizationId: patient.organizationId,
      patientCallSid: input.patientCallSid,
      sessionId: input.sessionId,
      fallbackPath: fallbackPathFor(input.originalUrl),
    });
    if (!row) return null; // a repeated TwiML request for a call already handled: Heather, never a second ring

    const holdSeconds = nurseLineHoldSeconds();
    const label = nurseScreenLabel(patient.firstName, patient.lastName);
    void ringNurses(row, numbers, holdSeconds, deps).catch((error) =>
      logger.error('Nurse line ring failed', error, { callflowEvent: 'nurse_line.ring_error', nurseLineCallId: row.id })
    );
    deps.schedule(() => {
      void fallBackToHeather(row.patientCallSid, 'hold_timeout', deps);
    }, holdSeconds * 1000);
    logger.info('Nurse line started', {
      callflowEvent: 'nurse_line.started',
      nurseLineCallId: row.id,
      patientId: patient.id,
      sessionId: input.sessionId,
      numbers: numbers.length,
      holdSeconds,
      labelHasName: label !== 'MedComm patient call.',
    });
    // The intro is the first thing this patient hears, and the call is already
    // being recorded, so the recording line goes here for a listed org.
    const disclosure = await recordingDisclosureForCall({
      organizationId: patient.organizationId,
      language: (patient as { language?: string | null }).language ?? null,
      direction: 'outbound',
    });
    return buildPatientHoldTwiml({
      conferenceName: conferenceNameFor(row.patientCallSid),
      waitUrl: url(deps, '/hold-wait', row.patientCallSid),
      ...(disclosure ? { recordingLine: recordingDisclosureLine(disclosure.language) } : {}),
    });
  } catch (error) {
    logger.error('Nurse line start failed; Heather takes the call', error, {
      callflowEvent: 'nurse_line.start_error',
      sessionId: input.sessionId,
    });
    return null;
  }
}

async function ringNurses(
  row: NurseLineCall,
  numbers: Array<{ phone: string }>,
  holdSeconds: number,
  deps: NurseLineDeps
): Promise<void> {
  const voice = deps.voice();
  const screenUrl = url(deps, '/screen', row.patientCallSid);
  const statusUrl = url(deps, '/nurse-status', row.patientCallSid);
  // demo-guard: n/a dials the organization's own nurse line numbers (staff), never a patient
  const results = await Promise.allSettled(
    numbers.map((n) => voice.dialStaffLeg(n.phone, screenUrl, statusUrl, nurseRingSeconds(holdSeconds)))
  );
  const sids = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.sid] : []));
  await deps.repo.recordNurseLegs(row.id, sids);
  logger.info('Nurse line ringing', {
    callflowEvent: 'nurse_line.ringing',
    nurseLineCallId: row.id,
    placed: sids.length,
    failed: results.length - sids.length,
  });
  if (sids.length === 0) await fallBackToHeather(row.patientCallSid, 'dial_failed', deps);
}

async function endLegs(sids: string[], deps: NurseLineDeps, except?: string | null): Promise<void> {
  const voice = deps.voice();
  await Promise.allSettled(sids.filter((sid) => sid !== except).map((sid) => voice.endCall(sid)));
}

/** No nurse in time (timer, hold backstop, every leg ended, dial failure): Heather takes the call. */
export async function fallBackToHeather(
  patientCallSid: string,
  reason: string,
  depsIn?: Partial<NurseLineDeps>
): Promise<boolean> {
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(patientCallSid);
    if (!row || row.state !== 'ringing') return false;
    const won = await deps.repo.leaveRinging(row.id, 'heather', { endReason: reason });
    if (!won) return false;
    await endLegs(won.nurseCallSids ?? [], deps);
    if (won.fallbackPath) {
      await deps.voice().updateCall(patientCallSid, buildRedirectTwiml(`${deps.baseUrl()}${won.fallbackPath}`));
    }
    logger.info('No nurse in time; Heather takes the call', {
      callflowEvent: 'nurse_line.heather_fallback',
      nurseLineCallId: won.id,
      reason,
      nursesRung: won.nursesRung,
    });
    return true;
  } catch (error) {
    logger.error('Nurse line fallback failed', error, { callflowEvent: 'nurse_line.fallback_error', reason });
    return false;
  }
}

/** A nurse answered: the screen TwiML, or "no longer on hold" when it is too late. */
export async function nurseScreen(patientCallSid: string, depsIn?: Partial<NurseLineDeps>): Promise<string> {
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(patientCallSid);
    if (!row || row.state !== 'ringing') {
      return buildHangupTwiml(row?.state === 'connected' ? NURSE_ALREADY_TAKEN : NURSE_PATIENT_GONE);
    }
    const patient = await deps.getPatient(row.patientId);
    return buildNurseScreenTwiml({
      label: nurseScreenLabel(patient?.firstName, patient?.lastName),
      acceptUrl: url(deps, '/accept', patientCallSid),
    });
  } catch (error) {
    logger.error('Nurse screen failed', error, { callflowEvent: 'nurse_line.screen_error' });
    return buildHangupTwiml(NURSE_PATIENT_GONE);
  }
}

/** The nurse's key press. Only "1" from the first nurse joins the patient. */
export async function acceptNurseLeg(
  input: { patientCallSid: string; nurseCallSid?: string | null; digits?: string | null; nursePhone?: string | null },
  depsIn?: Partial<NurseLineDeps>
): Promise<string> {
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(input.patientCallSid);
    if (!row) return buildHangupTwiml(NURSE_PATIENT_GONE);
    if (String(input.digits ?? '').trim() !== '1') return buildHangupTwiml();
    const won = await deps.repo.leaveRinging(row.id, 'connected', {
      endReason: 'nurse_answered',
      connectedNurseLast4: phoneLast4(input.nursePhone),
    });
    if (!won) {
      const now = await deps.repo.findByPatientCallSid(input.patientCallSid);
      return buildHangupTwiml(now?.state === 'connected' ? NURSE_ALREADY_TAKEN : NURSE_PATIENT_GONE);
    }
    void endLegs(won.nurseCallSids ?? [], deps, input.nurseCallSid ?? null);
    logger.info('Nurse took the call', {
      callflowEvent: 'nurse_line.connected',
      nurseLineCallId: won.id,
      secondsOnHold: Math.round((deps.now().getTime() - won.createdAt.getTime()) / 1000),
    });
    return buildNurseJoinTwiml(conferenceNameFor(input.patientCallSid));
  } catch (error) {
    logger.error('Nurse accept failed', error, { callflowEvent: 'nurse_line.accept_error' });
    return buildHangupTwiml(NURSE_PATIENT_GONE);
  }
}

/** A nurse leg's status. Once every leg has ended without a nurse, Heather takes over early. */
export async function onNurseLegStatus(
  input: { patientCallSid: string; nurseCallSid?: string | null; callStatus?: string | null },
  depsIn?: Partial<NurseLineDeps>
): Promise<void> {
  if (!isTerminalCallStatus(input.callStatus)) return;
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(input.patientCallSid);
    if (!row || row.state !== 'ringing') return;
    const updated = await deps.repo.countNurseLegEnded(row.id);
    if (updated && updated.state === 'ringing' && updated.nursesRung > 0 && updated.nurseLegsEnded >= updated.nursesRung) {
      await fallBackToHeather(input.patientCallSid, 'no_nurse_answered', deps);
    }
  } catch (error) {
    logger.error('Nurse leg status failed', error, { callflowEvent: 'nurse_line.leg_status_error' });
  }
}

/** Conference waitUrl backstop: a hold that outlived the timer (process restart) ends here. */
export async function onHoldWait(patientCallSid: string, depsIn?: Partial<NurseLineDeps>): Promise<void> {
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(patientCallSid);
    if (!row || row.state !== 'ringing') return;
    const waitedMs = deps.now().getTime() - row.createdAt.getTime();
    if (waitedMs > (nurseLineHoldSeconds() + 5) * 1000) {
      await fallBackToHeather(patientCallSid, 'hold_backstop', deps);
    }
  } catch (error) {
    logger.error('Nurse hold check failed', error, { callflowEvent: 'nurse_line.hold_wait_error' });
  }
}

/**
 * The patient's call reached a terminal status (status webhook). Stops any nurse
 * still ringing. Flag first: no lookup with the switch off.
 */
export async function onPatientCallEnded(patientCallSid: string, depsIn?: Partial<NurseLineDeps>): Promise<void> {
  if (depsIn?.isEnabled ? !depsIn.isEnabled() : !isFeatureEnabled('FEATURE_NURSE_LIVE_CALLS')) return;
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(patientCallSid);
    if (!row) return;
    const left = row.state === 'ringing' ? await deps.repo.leaveRinging(row.id, 'patient_left', { endReason: 'patient_hung_up' }) : null;
    if (left) {
      await endLegs(left.nurseCallSids ?? [], deps);
      logger.info('Patient hung up on hold; nurses stopped', {
        callflowEvent: 'nurse_line.patient_left',
        nurseLineCallId: left.id,
      });
    }
    await deps.repo.markEnded(row.id);
    // Heather never ran on these calls, so nothing else closes their session.
    const finalState = left ? left.state : row.state;
    if (row.sessionId && finalState === 'connected') {
      await deps.closeSession(row.sessionId, 'transferred', 'Nurse line: a nurse took the call');
    } else if (row.sessionId && finalState === 'patient_left') {
      await deps.closeSession(row.sessionId, 'patient_hangup', 'Nurse line: hung up while on hold');
    }
  } catch (error) {
    logger.error('Nurse line end-of-call failed', error, { callflowEvent: 'nurse_line.end_error' });
  }
}

/**
 * The patient's leg was classified as a machine (async AMD). 'connected' = a
 * nurse is already talking to a person: the caller must ignore the verdict.
 * 'stopped' = we were ringing nurses; they are stopped and voicemail proceeds.
 * 'none' = not a nurse line call. Flag first.
 */
export async function onMachineAnswer(
  patientCallSid: string,
  depsIn?: Partial<NurseLineDeps>
): Promise<'connected' | 'stopped' | 'none'> {
  if (depsIn?.isEnabled ? !depsIn.isEnabled() : !isFeatureEnabled('FEATURE_NURSE_LIVE_CALLS')) return 'none';
  try {
    const deps = await resolveDeps(depsIn);
    const row = await deps.repo.findByPatientCallSid(patientCallSid);
    if (!row) return 'none';
    if (row.state === 'connected') return 'connected';
    if (row.state !== 'ringing') return 'none';
    const won = await deps.repo.leaveRinging(row.id, 'voicemail', { endReason: 'machine_answered' });
    if (won) {
      await endLegs(won.nurseCallSids ?? [], deps);
      logger.info('Voicemail answered; nurses stopped', { callflowEvent: 'nurse_line.voicemail', nurseLineCallId: won.id });
      return 'stopped';
    }
    const now = await deps.repo.findByPatientCallSid(patientCallSid);
    return now?.state === 'connected' ? 'connected' : 'none';
  } catch (error) {
    logger.error('Nurse line machine check failed', error, { callflowEvent: 'nurse_line.machine_error' });
    return 'none';
  }
}
