/**
 * Prior auth execution for care loops (close the loop, C5.4; FEATURE_PRIOR_AUTH).
 *
 * submitPriorAuth — runs ONLY for an approved `pa_submit` proposal (one navigator
 * tap), never while the outreach hold is on. Builds the PAS request from the
 * loop's ehr_encounters facts and the patient's coverage (member id decrypted in
 * memory, never stored elsewhere), submits through the PAS client (which refuses
 * any host off PRIOR_AUTH_ALLOWED_HOSTS), records { status, trackingId,
 * submittedAt } on the loop, and moves it to waiting_external.
 *
 * inquirePriorAuth — the ladder's `pa_inquire` rung. Approved → close on payer
 * evidence and RELEASE the dependent visit loop (its booking proceeds through
 * the existing flow). Denied / partial → recorded; the ladder's next pass hands
 * off exactly once as prior_auth_denied. Pended → wait. A payer read is a READ:
 * it continues during the outreach hold.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { DischargeFacts } from '../../../../../packages/common/src/discharge-facts-types';
import type { CareLoop, Patient } from '../../../../../packages/storage/src/schema';

const logger = createLogger('care-loops-prior-auth');

export interface PriorAuthDeps {
  isOutreachOnHold(): Promise<boolean>;
  getFacts(ehrEncounterId: string): Promise<DischargeFacts | null>;
  readMemberId(patientId: string): Promise<string | null>;
  submit(bundle: unknown, scope: { patientId: string; careLoopId: string }): Promise<unknown>;
  inquire(bundle: unknown, scope: { patientId: string; careLoopId: string }): Promise<unknown[]>;
  getLoop(id: string): Promise<CareLoop | undefined>;
  listEpisodeLoops(episodeKey: string): Promise<CareLoop[]>;
  requestorNpi(): string | null;
  state: typeof import('../../../../../packages/triage/src/care-loop-state');
  logAction: typeof import('../../../../../packages/triage/src/heather-action-sites').logCareLoopAction;
}

export type SubmitResult = { status: 'submitted' | 'held' | 'not_ready' | 'error'; decision?: string };

function payerLabel(loop: CareLoop): string {
  return (loop.details?.labels as Record<string, string> | undefined)?.place ?? 'the payer';
}

export async function submitPriorAuth(loop: CareLoop, patient: Patient, now: Date, depsOverride: Partial<PriorAuthDeps> = {}): Promise<SubmitResult> {
  const deps = { ...(await defaultPriorAuthDeps()), ...depsOverride } as PriorAuthDeps;
  if (await deps.isOutreachOnHold()) return { status: 'held' };
  if (!loop.ehrEncounterId || !loop.externalRef) return { status: 'not_ready' };
  const facts = await deps.getFacts(loop.ehrEncounterId);
  if (!facts) return { status: 'not_ready' };
  const { buildPasRequestBundle, parsePasResponse } = await import('../../../../../packages/common/src/prior-auth');
  const scope = { patientId: patient.id, careLoopId: loop.id };
  // The navigator's tap on a loop already handed off (e.g. overdue for a tap) is
  // the care team handing it back: handed_off → working, then submit.
  if (loop.status === 'handed_off') {
    await deps.state.transitionLoopState({ loopId: loop.id, from: 'handed_off', to: 'working', expectedVersion: loop.version, actor: { type: 'care_team' }, at: now });
  }
  try {
    const pa = (loop.details.pa ?? {}) as Record<string, unknown>;
    const bundle = buildPasRequestBundle({
      facts,
      orderExternalId: `${loop.externalRef.resourceType}/${loop.externalRef.id}`,
      memberId: await deps.readMemberId(patient.id),
      requestorNpi: deps.requestorNpi(),
      expedited: pa.expedited === true,
      now,
    });
    const decision = parsePasResponse((await deps.submit(bundle, scope)) as never);
    await deps.state.updateLoopDetails({
      loopId: loop.id,
      at: now,
      patch: {
        pa: {
          status: decision.decision === 'pended' ? 'pended' : decision.decision === 'error' ? 'error' : decision.decision,
          submittedAt: now.toISOString(),
          inquiries: 0,
          mockPayer: decision.mockPayer,
          ...(decision.trackingId ? { trackingId: decision.trackingId } : {}),
          ...(decision.authorizationNumber ? { authorizationNumber: decision.authorizationNumber } : {}),
          ...(decision.denialReasonText ? { denialReasonText: decision.denialReasonText.slice(0, 300) } : {}),
          ...(decision.decision !== 'pended' && decision.decision !== 'error' ? { decidedAt: now.toISOString() } : {}),
        },
      },
    });
    const fresh = await deps.getLoop(loop.id);
    if (fresh && (fresh.status === 'open' || fresh.status === 'working')) {
      await deps.state.transitionLoopState({ loopId: fresh.id, from: fresh.status, to: 'waiting_external', expectedVersion: fresh.version, actor: { type: 'heather' }, nextCheckAt: now, at: now });
    }
    await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'pa_submit', outcome: decision.decision, nextCheckAt: now, at: now });
    void deps.logAction({ patientId: patient.id, loopId: loop.id, at: now, kind: 'routed', summary: `Sent the prior authorization to ${payerLabel(loop)}.`, outcome: 'pending_verification' });
    return { status: 'submitted', decision: decision.decision };
  } catch (error) {
    logger.warn('Prior auth submission failed', { loopId: loop.id, error: error instanceof Error ? error.message : String(error) });
    await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'pa_submit', outcome: 'error', at: now });
    return { status: 'error' };
  }
}

export async function inquirePriorAuth(
  loop: CareLoop,
  patient: Patient,
  now: Date,
  depsOverride: Partial<PriorAuthDeps> = {},
  opts: { nextCheckAt?: Date } = {}
): Promise<void> {
  const deps = { ...(await defaultPriorAuthDeps()), ...depsOverride } as PriorAuthDeps;
  const pa = (loop.details.pa ?? {}) as Record<string, any>;
  if (!pa.trackingId || !loop.ehrEncounterId || !loop.externalRef) {
    await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'pa_inquire', outcome: 'no_tracking_id', at: now });
    return;
  }
  const facts = await deps.getFacts(loop.ehrEncounterId);
  if (!facts) return;
  const { buildPasInquiryBundle, parsePasResponse } = await import('../../../../../packages/common/src/prior-auth');
  const scope = { patientId: patient.id, careLoopId: loop.id };
  let decision;
  try {
    const bundle = buildPasInquiryBundle({
      facts,
      orderExternalId: `${loop.externalRef.resourceType}/${loop.externalRef.id}`,
      memberId: await deps.readMemberId(patient.id),
      requestorNpi: deps.requestorNpi(),
      administrationReferenceNumber: String(pa.trackingId),
      now,
    });
    const [response] = await deps.inquire(bundle, scope);
    decision = parsePasResponse((response ?? null) as never);
  } catch (error) {
    logger.warn('Prior auth inquiry failed', { loopId: loop.id, error: error instanceof Error ? error.message : String(error) });
    decision = null;
  }
  const inquiries = Number(pa.inquiries ?? 0) + 1;
  const status = !decision || decision.decision === 'error' ? 'error' : decision.decision;
  await deps.state.updateLoopDetails({
    loopId: loop.id,
    at: now,
    patch: {
      pa: {
        status,
        inquiries,
        ...(decision?.authorizationNumber ? { authorizationNumber: decision.authorizationNumber } : {}),
        ...(decision?.denialReasonText ? { denialReasonText: decision.denialReasonText.slice(0, 300) } : {}),
        ...(status === 'approved' || status === 'denied' || status === 'partial' ? { decidedAt: now.toISOString() } : {}),
      },
    },
  });
  await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'pa_inquire', outcome: status, at: now, ...(opts.nextCheckAt ? { nextCheckAt: opts.nextCheckAt } : {}) });

  if (status === 'approved') {
    await deps.state.applyLoopEvidence({
      loopId: loop.id,
      evidence: { source: 'payer', key: 'pa_approved', closes: true, at: now, refType: 'pas', refId: String(pa.trackingId).slice(0, 80), mock: decision?.mockPayer === true },
    });
    void deps.logAction({ patientId: patient.id, loopId: loop.id, at: now, kind: 'verified', summary: `${payerLabel(loop)} approved the prior authorization.`, outcome: 'verified' });
    // Release the visit that was waiting on this approval.
    for (const dependent of (await deps.listEpisodeLoops(loop.episodeKey)).filter((l) => l.dependsOnLoopId === loop.id)) {
      await deps.state.updateLoopDetails({ loopId: dependent.id, patch: { releasedAt: now.toISOString() }, at: now });
      await deps.state.recordLoopAttempt({ loopId: dependent.id, rung: 'released', outcome: 'dependency_approved', nextCheckAt: now, at: now });
    }
  }
}

async function defaultPriorAuthDeps(): Promise<PriorAuthDeps> {
  const [hold, { ehrEncounterRepository }, { patientCoverageRepository }, { careLoopRepository }, { integrationCallRepository }, pas, state, sites] = await Promise.all([
    import('../../../../../packages/storage/src/lib/outreach-hold'),
    import('../../../../../packages/storage/src/repositories/ehr-encounter-repository'),
    import('../../../../../packages/storage/src/repositories/patient-coverage-repository'),
    import('../../../../../packages/storage/src/repositories/care-loop-repository'),
    import('../../../../../packages/storage/src/repositories/integration-call-repository'),
    import('../../../../../packages/common/src/prior-auth'),
    import('../../../../../packages/triage/src/care-loop-state'),
    import('../../../../../packages/triage/src/heather-action-sites'),
  ]);
  const client = (scope: { patientId: string; careLoopId: string }) =>
    pas.createPasClient({
      baseUrl: process.env.PRIOR_AUTH_PAS_BASE_URL?.trim() || 'http://localhost:8091',
      audit: (event) => void integrationCallRepository.insert({ vendor: 'pas', ...scope, ...event }).catch(() => undefined),
    });
  return {
    isOutreachOnHold: () => hold.isOutreachOnHold(),
    getFacts: async (id) => ((await ehrEncounterRepository.getById(id))?.facts as unknown as DischargeFacts) ?? null,
    readMemberId: async (patientId) => (await patientCoverageRepository.readForEligibility(patientId).catch(() => null))?.memberId ?? null,
    submit: (bundle, scope) => client(scope).submit(bundle as never),
    inquire: (bundle, scope) => client(scope).inquire(bundle as never),
    getLoop: (id) => careLoopRepository.getById(id),
    listEpisodeLoops: (episodeKey) => careLoopRepository.listByEpisode(episodeKey),
    requestorNpi: () => process.env.ELIGIBILITY_REQUESTING_NPI?.trim() || null,
    state,
    logAction: sites.logCareLoopAction,
  };
}
