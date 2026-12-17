/**
 * Live call supervision: the process's default dependencies, in one place.
 * Tests and the synthetic runner build their own (memory store, fake
 * telephony, fake clock); production uses these.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isWithinCoverageHours } from '../../../../../packages/common/src/coverage-hours';
import { callSupervisionStore, createDbHeartbeatPort, createDbRoutingPort } from '../../../../../packages/triage/src/call-supervision/db-ports';
import { isCallSupervisionEnabled } from '../../../../../packages/triage/src/call-supervision/settings';
import { organizationRepository } from '../../../../../packages/storage/src/repositories/organization-repository';
import { patientRepository } from '../../../../../packages/storage/src/repositories/patient-repository';
import { userRepository } from '../../../../../packages/storage/src/repositories/user-repository';
import { resolveSupervisionActor, type SupervisionActor } from './access';
import { getCallSupervisionHub } from './hub';
import type { LiveSessionDeps } from './live-session';
import type { GatewayDeps } from './socket';
import { createTwilioTelephonyPort, type TelephonyPort, type TelephonyStatusDeps } from './telephony';
import { SYNTHETIC_SID_PREFIX, syntheticTelephonyFor } from './telephony-registry';

const logger = createLogger('call-supervision');

/** One structured line: event name plus ids and codes. Never text, never names. */
export function supervisionLog(event: string, data: Record<string, string | number | boolean | null>): void {
  logger.info(event, { callflowEvent: event, ...data });
}

export function defaultLiveSessionDeps(): LiveSessionDeps {
  const heartbeat = createDbHeartbeatPort();
  return {
    store: callSupervisionStore,
    hub: getCallSupervisionHub(),
    routing: createDbRoutingPort(),
    readHeartbeat: () => heartbeat.read(),
    isWithinCoverage: (date) => isWithinCoverageHours(date),
    now: () => new Date(),
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      (handle as { unref?: () => void }).unref?.();
      return handle;
    },
    clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    log: supervisionLog,
  };
}

let telephonyOverride: TelephonyPort | null = null;

/**
 * The process's hang-up port: a synthetic call SID goes to that call's fake
 * adapter (and is refused if none is registered); every other SID goes to
 * Twilio through the existing voice client.
 */
export function getTelephonyPort(): TelephonyPort {
  if (telephonyOverride) return telephonyOverride;
  const twilio = createTwilioTelephonyPort();
  return {
    async hangUp(callSid) {
      const fake = syntheticTelephonyFor(callSid);
      if (fake) return fake.hangUp(callSid);
      if (callSid.startsWith(SYNTHETIC_SID_PREFIX)) return { ok: false, code: 'synthetic_call_not_live' };
      return twilio.hangUp(callSid);
    },
  };
}

/** Test seam: route every hang-up to a fake adapter. */
export function setTelephonyPort(port: TelephonyPort | null): void {
  telephonyOverride = port;
}

/** Staff display names (users only; never patients). */
export function staffNames(): (ids: readonly string[]) => Promise<Map<string, string>> {
  return async (ids) => {
    const out = new Map<string, string>();
    await Promise.all(
      [...new Set(ids)].slice(0, 25).map(async (id) => {
        const user = await userRepository.findById(id).catch(() => undefined);
        const name = user?.name?.trim() || user?.email || null;
        if (name) out.set(id, name);
      })
    );
    return out;
  };
}

/** A fresh actor for a socket user: role and active memberships read now (role fallback as requireAuth). */
export async function loadSupervisionActor(userId: string): Promise<SupervisionActor | null> {
  const user = await userRepository.findById(userId).catch(() => undefined);
  if (!user) return null;
  return resolveSupervisionActor(
    { id: user.id, role: user.role || 'case_manager', name: user.name, email: user.email },
    { listActiveOrgIdsForUser: (id) => organizationRepository.listActiveOrgIdsForUser(id) }
  );
}

export function defaultGatewayDeps(): GatewayDeps {
  return {
    store: callSupervisionStore,
    hub: getCallSupervisionHub(),
    names: staffNames(),
    now: () => new Date(),
    enabled: () => isCallSupervisionEnabled(),
    loadActor: loadSupervisionActor,
    patientVisibleFor: async (actor, patientId) => {
      if (actor.role === 'admin') return true;
      const patient = await patientRepository.findById(patientId).catch(() => undefined);
      return Boolean(patient?.organizationId && actor.orgIds.includes(patient.organizationId));
    },
    log: supervisionLog,
  };
}

export function defaultTelephonyStatusDeps(): TelephonyStatusDeps {
  return { store: callSupervisionStore, hub: getCallSupervisionHub(), routing: createDbRoutingPort(), now: () => new Date() };
}
