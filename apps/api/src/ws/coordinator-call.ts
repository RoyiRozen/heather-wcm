/**
 * Coordinator-call voice bridge (FEATURE_COORDINATOR_BOOKING): Heather calling a
 * patient's coordinator/navigator, a routed follow-up office, or an errand
 * counterpart (pharmacy, ride line, supplier, home health, records office).
 *
 * The shared office-call bridge core lives in ws/office-call-bridge.ts; this
 * file only says which rail this is: keyed to a coordinator_appointment_requests
 * row (status 'calling', with a brief), persona chosen by the brief's own
 * discriminant, outcome routed to handleCoordinatorCallOutcome(). Mounted at
 * /ws/coordinator-call only when FEATURE_COORDINATOR_BOOKING is on.
 *
 * Live call supervision (FEATURE_LIVE_CALL_SUPERVISION) rides on the shared
 * core. A real coordinator request is never supervised: no reviewed workflow
 * exists for it, so its loaded brief carries no supervision binding (enabling
 * one is docs/call-supervision/ENABLEMENT.md). The synthetic demo and the tests
 * pass their own loader, outcome and transcript sinks, sockets and timers
 * through the constructor (CoordinatorBridgeDeps).
 */

import { coordinatorAppointmentRequestRepository } from '../../../../packages/storage/src/repositories/coordinator-appointment-request-repository';
import {
  buildClinicCallInstructions,
  buildThirdPartyCallInstructions,
  isThirdPartyCallKind,
  type ClinicCallBrief,
  type ThirdPartyCallBrief,
} from '../../../../packages/triage/src/clinic-call-prompts';
import { patientIdentifierDigits } from '../../../../packages/triage/src/office-line/keys';
import type { OfficeCallGoal } from '../../../../packages/triage/src/office-line/navigator';
import { handleCoordinatorCallOutcome } from '../lib/coordinator-call';
import type { ClinicCallOutcome } from '../lib/consumer-clinic-call';
import {
  buildOfficeCallSessionUpdateForTests,
  defaultOfficeCallBridgeDeps,
  OfficeCallRealtimeServer,
  type OfficeCallBridgeDeps,
  type OfficeCallLoadedBrief,
  type OfficeCallRail,
} from './office-call-bridge';

export type { BridgeSocket } from './office-call-bridge';

/** The coordinator rail's attempt cap (COORDINATOR_CALL_MAX_ATTEMPTS in lib/coordinator-call.ts). */
const MAX_ATTEMPTS = 3;

async function identifiersFor(patientId: string, brief: Record<string, unknown>): Promise<string[]> {
  // Loaded only for shadow/on calls. The coordinator brief carries no date of
  // birth on purpose, so the keypad check reads it from the patient row.
  const { patientRepository } = await import('../../../../packages/storage/src/repositories/patient-repository');
  const patient = await patientRepository.findById(patientId).catch(() => undefined);
  return patientIdentifierDigits({
    dateOfBirth: ((patient as { dateOfBirth?: Date | string | null } | undefined)?.dateOfBirth ?? (brief.userDob as string | null | undefined)) ?? null,
    phone: (patient?.phone as string | null | undefined) ?? (brief.userPhoneForCallback as string | null | undefined) ?? null,
  });
}

export const coordinatorCallRail: OfficeCallRail = {
  rail: 'coordinator',
  loggerName: 'coordinator-call-ws',
  label: 'Coordinator',
  idParam: 'requestId',
  missingIdReason: 'no_request_id',
  missingBriefMessage: 'Coordinator call: no calling request/brief for stream',
  flag: 'FEATURE_COORDINATOR_BOOKING',
  usageFeature: 'coordinator_call_voice',
  heardLabel: 'COORDINATOR',
  outcomeHandlerName: 'handleCoordinatorCallOutcome',
  async loadBrief(requestId, opts) {
    const request = await coordinatorAppointmentRequestRepository.findById(requestId);
    if (!request || request.status !== 'calling') return null;
    const brief = request.brief as (ClinicCallBrief & Partial<ThirdPartyCallBrief>) | null;
    if (!brief) return null;
    const raw = brief as unknown as Record<string, unknown>;
    const lineContext = opts.withLineContext
      ? {
          goal: (isThirdPartyCallKind(brief.callKind) ? brief.callKind : 'booking') as OfficeCallGoal,
          extension: typeof raw.dialExtension === 'string' ? raw.dialExtension : null,
          identifiers: await identifiersFor(request.patientId, raw),
          attempt: request.attempts ?? 1,
          maxAttempts: MAX_ATTEMPTS,
          orgName: typeof raw.callerOrgName === 'string' ? raw.callerOrgName : null,
        }
      : undefined;
    // G6: the stored brief says which persona this call is. A pharmacy/transport
    // brief carries no surname, no DOB and no referral line, so it must never be
    // rendered by the booking persona — the discriminant, not the row's callKind,
    // decides, because the brief is the thing that actually holds the facts.
    if (isThirdPartyCallKind(brief.callKind)) {
      const thirdParty = brief as unknown as ThirdPartyCallBrief;
      return {
        instructions: buildThirdPartyCallInstructions(thirdParty, { officeNav: opts.officeNav }),
        brief: raw,
        patientId: request.patientId,
        logFields: { mode: thirdParty.callKind },
        lineContext,
      };
    }
    return {
      instructions: buildClinicCallInstructions(brief as ClinicCallBrief, { officeNav: opts.officeNav }),
      brief: raw,
      patientId: request.patientId,
      logFields: { mode: (brief as ClinicCallBrief).mode },
      lineContext,
    };
  },
  async persistTranscript(requestId, transcript) {
    await coordinatorAppointmentRequestRepository.update(requestId, { transcript });
  },
  handleOutcome: (requestId, outcome, opts) => handleCoordinatorCallOutcome(requestId, outcome, opts),
};

/** What a coordinator call loads: the rail's brief, with an optional supervision binding. */
export interface LoadedCallSession extends Partial<Omit<OfficeCallLoadedBrief, 'instructions' | 'brief'>> {
  instructions: string;
  brief: ClinicCallBrief | ThirdPartyCallBrief | Record<string, unknown>;
}

export interface CoordinatorBridgeDeps extends OfficeCallBridgeDeps {
  loadSession(requestId: string, opts?: { officeNav: boolean; withLineContext: boolean }): Promise<LoadedCallSession | null>;
  onOutcome(requestId: string, outcome: ClinicCallOutcome, transcript: string): Promise<void>;
  persistTranscript(requestId: string, text: string): Promise<void>;
}

/**
 * The production dependencies. A real coordinator request is never
 * supervised: no reviewed workflow exists for it (workflowForWorkItem returns
 * null), so its loaded session carries supervision: null.
 */
export function defaultCoordinatorBridgeDeps(): CoordinatorBridgeDeps {
  return {
    ...defaultOfficeCallBridgeDeps(),
    loadSession: async (requestId, opts = { officeNav: false, withLineContext: false }) => {
      const loaded = await coordinatorCallRail.loadBrief(requestId, opts);
      return loaded ? { ...loaded, supervision: null } : null;
    },
    onOutcome: (requestId, outcome, transcript) => coordinatorCallRail.handleOutcome(requestId, outcome, { transcript }),
    persistTranscript: (requestId, text) => coordinatorCallRail.persistTranscript(requestId, text),
  };
}

function coordinatorRailWith(deps: CoordinatorBridgeDeps): OfficeCallRail {
  return {
    ...coordinatorCallRail,
    loadBrief: async (requestId, opts) => {
      const loaded = await deps.loadSession(requestId, opts);
      if (!loaded) return null;
      return { patientId: null, logFields: {}, ...loaded, brief: loaded.brief as Record<string, unknown> };
    },
    persistTranscript: (requestId, transcript) => deps.persistTranscript(requestId, transcript),
    handleOutcome: (requestId, outcome, opts) => deps.onOutcome(requestId, outcome, opts.transcript),
  };
}

/** Test seam: the exact session.update a coordinator call sends (an unsupervised call's is pinned byte-identical). */
export const buildCoordinatorSessionUpdateForTests = buildOfficeCallSessionUpdateForTests;

export class CoordinatorCallRealtimeServer extends OfficeCallRealtimeServer {
  constructor(deps?: Partial<CoordinatorBridgeDeps>) {
    const resolved: CoordinatorBridgeDeps = { ...defaultCoordinatorBridgeDeps(), ...(deps ?? {}) };
    super(coordinatorRailWith(resolved), resolved);
  }
}
