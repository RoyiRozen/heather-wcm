/**
 * Execute approved care-loop proposals (close the loop, C5.2 / C5.4).
 *
 * ONE TAP, THEN THE SWEEP. The approval only stamps approved_at; the work runs
 * here on the next every-minute pass. Claim first (markActionExecuted is a CAS on
 * executed_at, so the cron route and the in-process pass never run the same
 * proposal twice — which for a prior auth would be a duplicate payer
 * submission), do the work, then record the result.
 *
 * Steps that reach outside MedComm (PA submit, records send, referral resend,
 * ride booking) wait while the outreach hold is on; they are not claimed, so
 * lifting the hold resumes them. Marking a result reviewed is internal and runs.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { HeatherAction } from '../../../../../packages/storage/src/schema';
import type { CareLoopProposalAction } from '../../../../../packages/triage/src/heather-actions';

const logger = createLogger('care-loop-proposals');

const OUTSIDE_MEDCOMM: ReadonlySet<CareLoopProposalAction> = new Set(['pa_submit', 'records_send', 'referral_resend', 'ride_booking']);

export interface ProposalDeps {
  isOutreachOnHold(): Promise<boolean>;
  listApprovedUnexecuted(): Promise<HeatherAction[]>;
  claim(actionId: string, now: Date): Promise<boolean>;
  recordResult(actionId: string, ref: string, outcome: 'done' | 'failed' | 'pending_verification'): Promise<void>;
  getLoop: (id: string) => Promise<import('../../../../../packages/storage/src/schema').CareLoop | undefined>;
  getPatient: (id: string) => Promise<import('../../../../../packages/storage/src/schema').Patient | undefined>;
  submitPriorAuth: typeof import('./prior-auth').submitPriorAuth;
  state: Pick<typeof import('../../../../../packages/triage/src/care-loop-state'), 'updateLoopDetails' | 'recordLoopAttempt'>;
}

export type ProposalOutcome = 'executed' | 'held' | 'failed' | 'skipped';

function careLoopExecution(action: HeatherAction): { action: CareLoopProposalAction; loopId: string } | null {
  const e = action.execution as Record<string, unknown> | null;
  if (!e || e.type !== 'care_loop' || typeof e.loopId !== 'string' || typeof e.action !== 'string') return null;
  return { action: e.action as CareLoopProposalAction, loopId: e.loopId };
}

export function isCareLoopProposal(action: HeatherAction): boolean {
  return careLoopExecution(action) !== null;
}

export async function executeCareLoopProposal(action: HeatherAction, now: Date, depsOverride: Partial<ProposalDeps> = {}): Promise<ProposalOutcome> {
  const deps = { ...(await defaultProposalDeps()), ...depsOverride } as ProposalDeps;
  const exec = careLoopExecution(action);
  if (!exec) return 'skipped';
  if (OUTSIDE_MEDCOMM.has(exec.action) && (await deps.isOutreachOnHold())) return 'held';
  if (!(await deps.claim(action.id, now))) return 'skipped';

  try {
    const loop = await deps.getLoop(exec.loopId);
    const patient = loop ? await deps.getPatient(loop.patientId) : undefined;
    if (!loop || !patient) {
      await deps.recordResult(action.id, 'loop_missing', 'failed');
      return 'failed';
    }
    switch (exec.action) {
      case 'pa_submit': {
        const result = await deps.submitPriorAuth(loop, patient, now);
        if (result.status === 'submitted') {
          await deps.recordResult(action.id, `pa_${result.decision ?? 'submitted'}`, 'done');
          return 'executed';
        }
        await deps.recordResult(action.id, `pa_${result.status}`, 'failed');
        return 'failed';
      }
      case 'ride_booking':
        // Approval to book = approval to place the ride-line call; the ladder places it next pass.
        await deps.recordResult(action.id, 'ride_call_next_pass', 'done');
        await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'proposal', outcome: 'ride_booking_approved', nextCheckAt: now, at: now });
        return 'executed';
      case 'records_send':
        // Export now (the dashboard copy/print); fax or Direct later.
        await deps.state.updateLoopDetails({ loopId: loop.id, patch: { records: { sendProposed: true } }, at: now });
        await deps.recordResult(action.id, 'export_ready', 'done');
        await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'proposal', outcome: 'records_send_approved', nextCheckAt: new Date(now.getTime() + 24 * 3_600_000), at: now });
        return 'executed';
      case 'referral_resend':
        await deps.state.updateLoopDetails({ loopId: loop.id, patch: { referral: { resendProposed: true } }, at: now });
        await deps.recordResult(action.id, 'export_ready', 'done');
        await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'proposal', outcome: 'referral_resend_approved', nextCheckAt: new Date(now.getTime() + 24 * 3_600_000), at: now });
        return 'executed';
      case 'result_reviewed':
        await deps.state.updateLoopDetails({ loopId: loop.id, patch: { result: { reviewedAt: now.toISOString() } }, at: now });
        await deps.recordResult(action.id, 'reviewed', 'done');
        await deps.state.recordLoopAttempt({ loopId: loop.id, rung: 'proposal', outcome: 'result_reviewed', nextCheckAt: now, at: now });
        return 'executed';
    }
  } catch (error) {
    logger.error('Care-loop proposal execution failed', error, { actionId: action.id });
    await deps.recordResult(action.id, 'execution_error', 'failed').catch(() => undefined);
    return 'failed';
  }
}

/** Every approved, unexecuted care-loop proposal. Called by the care-loop sweep and by executeApprovedHeatherActions. */
export async function executeApprovedCareLoopProposals(now: Date, depsOverride: Partial<ProposalDeps> = {}): Promise<Record<ProposalOutcome, number>> {
  const deps = { ...(await defaultProposalDeps()), ...depsOverride } as ProposalDeps;
  const tally: Record<ProposalOutcome, number> = { executed: 0, held: 0, failed: 0, skipped: 0 };
  const rows = (await deps.listApprovedUnexecuted().catch(() => [])).filter(isCareLoopProposal);
  for (const row of rows) tally[await executeCareLoopProposal(row, now, deps)] += 1;
  return tally;
}

async function defaultProposalDeps(): Promise<ProposalDeps> {
  const [hold, { heatherActionRepository }, actions, { careLoopRepository }, { patientRepository }, prior, state] = await Promise.all([
    import('../../../../../packages/storage/src/lib/outreach-hold'),
    import('../../../../../packages/storage/src/repositories/heather-action-repository'),
    import('../../../../../packages/triage/src/heather-actions'),
    import('../../../../../packages/storage/src/repositories/care-loop-repository'),
    import('../../../../../packages/storage/src/repositories/patient-repository'),
    import('./prior-auth'),
    import('../../../../../packages/triage/src/care-loop-state'),
  ]);
  return {
    isOutreachOnHold: () => hold.isOutreachOnHold(),
    listApprovedUnexecuted: () => heatherActionRepository.listApprovedUnexecuted(),
    claim: async (id, now) => Boolean(await actions.markActionExecuted(id, 'executing', 'pending_verification', now)),
    recordResult: async (id, ref, outcome) => void (await actions.recordActionExecutionResult(id, ref, outcome)),
    getLoop: (id) => careLoopRepository.getById(id),
    getPatient: (id) => patientRepository.findById(id),
    submitPriorAuth: prior.submitPriorAuth,
    state,
  };
}
