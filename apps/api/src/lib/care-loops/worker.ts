/**
 * The care-loop worker (close the loop, C5.2; FEATURE_CARE_LOOPS).
 *
 * runCareLoopSweep({ now, limit }) rides the every-minute pass (the
 * /api/cron/protocol-executor route and the in-process interval in server.ts —
 * the only two call sites; `now` is a parameter so the demo advance script can
 * drive simulated time). For each due loop of an enrolled patient in an enabled
 * org it:
 *   1. claims the loop (CAS on version, lease 10 minutes — a lost claim does nothing)
 *   2. builds the ladder context (reads only)
 *   3. asks the pure ladder for ONE step
 *   4. executes it through EXISTING rails: the one writer for loop state, the
 *      care-loop ledger helpers, the coordinator-call pipeline (third-party
 *      calls), the eligibility seam, the PAS client (via prior-auth.ts),
 *      followup routing, and addTouchpointToProtocol (patient calls: cap
 *      enforced, clamped, only if no contact is due within 36h)
 *   5. records an attempt and the next check time
 * Outreach hold: every step that reaches outside MedComm (third-party calls,
 * patient touchpoints; PA submits in proposals.ts) is skipped and recorded;
 * reads continue. One failing loop never stops the sweep; nothing here throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { CareLoop, CareLoopStatus, Patient } from '../../../../../packages/storage/src/schema';
import { decideNextLoopStep, type LadderLoop, type LoopStep } from '../../../../../packages/triage/src/care-loop-ladder';
import { buildLoopWorkContext, type LoopWorkContext } from './context';
import { defaultCareLoopWorkerDeps, type CareLoopWorkerDeps } from './deps';
import { callFactsFor, closeSummary, handoffSummary, loopTitle, proposalSummary } from './text';

const logger = createLogger('care-loop-worker');

const HOUR = 3_600_000;
const LEASE_MS = 10 * 60_000;
const TOUCHPOINT_LOOKAHEAD_MS = 36 * HOUR;

export interface CareLoopSweepSummary {
  skipped?: 'flag_off';
  due: number;
  claimed: number;
  steps: Record<string, number>;
  errors: number;
  proposals?: Record<string, number>;
}

function ladderLoop(loop: CareLoop): LadderLoop {
  return {
    kind: loop.kind,
    status: loop.status,
    specKey: loop.specKey,
    externalRef: loop.externalRef ?? null,
    dueBy: loop.dueBy,
    createdAt: loop.createdAt,
    details: loop.details ?? {},
    attempts: loop.attempts ?? [],
  };
}

/** Move the loop to `to` from wherever it is now (re-read, so versions never go stale). */
async function moveTo(deps: CareLoopWorkerDeps, loopId: string, to: CareLoopStatus, now: Date, extra: Record<string, unknown> = {}): Promise<boolean> {
  const fresh = await deps.getLoop(loopId);
  if (!fresh || fresh.status === to) return Boolean(fresh);
  const result = await deps.state.transitionLoopState({
    loopId,
    from: fresh.status,
    to,
    expectedVersion: fresh.version,
    actor: { type: 'heather' },
    at: now,
    ...extra,
  });
  return result.ok;
}

async function attempt(deps: CareLoopWorkerDeps, loopId: string, rung: string, outcome: string, now: Date, nextCheckAt: Date | null, extra: { note?: string; coordinatorRequestId?: string } = {}) {
  await deps.state.recordLoopAttempt({ loopId, rung, outcome, at: now, nextCheckAt, ...extra });
}

async function execute(step: LoopStep, loop: CareLoop, patient: Patient, wc: LoopWorkContext, deps: CareLoopWorkerDeps, now: Date, hold: boolean): Promise<void> {
  const recheck = new Date(now.getTime() + wc.ctx.policy.recheckEveryHours * HOUR);
  const labels = (loop.details.labels ?? {}) as Record<string, string>;

  if (step.type !== 'wait' && loop.status === 'open') await moveTo(deps, loop.id, 'working', now);

  switch (step.type) {
    case 'wait':
      await attempt(deps, loop.id, 'wait', step.reason, now, new Date(step.until));
      return;

    case 'record_check': {
      const scope = { patientId: patient.id, careLoopId: loop.id };
      if (step.source === 'ehr') {
        if (!wc.connectionId || !loop.externalRef) {
          await attempt(deps, loop.id, step.reason, 'no_ehr', now, recheck);
          return;
        }
        if (loop.kind === 'prescription_fill') {
          const ref = `${loop.externalRef.resourceType}/${loop.externalRef.id}`;
          const dispensed = (await deps.dispensesFor(wc.connectionId, ref, scope)).some((d) => (d as { status?: string }).status === 'completed');
          if (dispensed) {
            await deps.state.applyLoopEvidence({ loopId: loop.id, evidence: { source: 'ehr', key: 'ehr_dispensed', closes: true, at: now, refType: 'MedicationDispense' } });
            void deps.ledger.logCareLoopAction({ patientId: patient.id, loopId: loop.id, at: now, kind: 'verified', summary: `${loopTitle(loop)}: done, confirmed by the chart.`, outcome: 'verified' });
            return;
          }
          await attempt(deps, loop.id, step.reason, 'not_dispensed', now, now);
          return;
        }
        const resource = (await deps.readEhr(wc.connectionId, loop.externalRef, scope)) as { resourceType?: string; status?: string } | null;
        if (loop.kind === 'followup_visit') {
          const fulfilled = (resource?.resourceType === 'ServiceRequest' && resource.status === 'completed') || (resource?.resourceType === 'Appointment' && resource.status === 'fulfilled');
          if (fulfilled) {
            await deps.state.applyLoopEvidence({ loopId: loop.id, evidence: { source: 'ehr', key: 'ehr_visit_fulfilled', closes: true, at: now } });
            void deps.ledger.logCareLoopAction({ patientId: patient.id, loopId: loop.id, at: now, kind: 'verified', summary: `${loopTitle(loop)}: done, confirmed by the chart.`, outcome: 'verified' });
            return;
          }
          await attempt(deps, loop.id, step.reason, 'not_fulfilled', now, now);
          return;
        }
        if (loop.kind === 'pending_result') {
          const status = resource?.status ?? 'unknown';
          const prior = (loop.details.result ?? {}) as { rereads?: number; finalAt?: string };
          const final = ['final', 'amended', 'corrected'].includes(status);
          await deps.state.updateLoopDetails({
            loopId: loop.id,
            at: now,
            patch: { result: { status: status.slice(0, 20), rereads: (prior.rereads ?? 0) + 1, ...(final && !prior.finalAt ? { finalAt: now.toISOString() } : {}) } },
          });
          await attempt(deps, loop.id, step.reason, status, now, final ? now : recheck);
          return;
        }
        await attempt(deps, loop.id, step.reason, 'unsupported_kind', now, recheck);
        return;
      }
      if (step.check === 'pa_inquire') {
        await moveTo(deps, loop.id, 'waiting_external', now);
        await deps.paInquire(loop, patient, now, recheck);
        return;
      }
      // Eligibility (coverage_active, or the transport benefit check).
      const result = await deps.checkEligibility(patient, loop.id);
      const coverage = await deps.getCoverage(patient.id);
      const status = result.status === 'active' || result.status === 'inactive' ? result.status : 'unknown';
      if (coverage) await deps.recordCoverageCheck(coverage.id, { status, benefits: result.benefits as Record<string, unknown> | undefined, at: now });
      if (loop.kind === 'coverage_active') {
        await deps.state.updateLoopDetails({
          loopId: loop.id,
          at: now,
          patch: {
            coverage: {
              status: result.status,
              checkedAt: now.toISOString(),
              ...(result.testMode ? { testMode: true } : {}),
              ...(result.benefits?.planLabel || coverage?.planLabel ? { planLabel: (result.benefits?.planLabel ?? coverage?.planLabel)!.slice(0, 200) } : {}),
            },
          },
        });
        await attempt(deps, loop.id, 'eligibility_check', result.status, now, result.status === 'active' ? null : recheck);
        if (result.status === 'active') {
          await deps.state.applyLoopEvidence({ loopId: loop.id, evidence: { source: 'payer', key: 'eligibility_active', closes: true, at: now, testMode: result.testMode === true } });
          void deps.ledger.logCareLoopAction({
            patientId: patient.id,
            loopId: loop.id,
            at: now,
            kind: 'verified',
            summary: `Checked coverage with the payer: active${result.testMode ? ' (clearinghouse test mode)' : ''}.`,
            outcome: 'verified',
          });
        }
        return;
      }
      await attempt(deps, loop.id, 'benefit_check', String(result.benefits?.transportBenefit ?? 'unknown'), now, now);
      return;
    }

    case 'third_party_call': {
      if (hold) {
        await deps.state.updateLoopDetails({ loopId: loop.id, patch: { lastSkipReason: 'outreach_hold' }, at: now });
        await attempt(deps, loop.id, 'hold', 'outreach_hold', now, new Date(now.getTime() + HOUR));
        return;
      }
      const facts = callFactsFor(step, loop, {
        facilityLabel: wc.facilityLabel,
        dischargeAt: wc.dischargeAt,
        appointmentAt: wc.appointmentAt,
        rideLine: wc.rideLine,
        targetVisitPlace: wc.targetVisitPlace,
      });
      const phone = step.callKind === 'transport' ? wc.rideLine?.phone : (loop.details.counterpartPhone as string | undefined);
      if (!facts || !phone) {
        await execute({ type: 'handoff', exception: 'no_destination_configured', reason: 'missing_call_facts', item: loopTitle(loop), outcome: 'missing the place or number to call' }, loop, patient, wc, deps, now, hold);
        return;
      }
      const request = await deps.createCoordinatorRequest({
        patientId: patient.id,
        callKind: step.callKind,
        destinationPhone: phone,
        coordinatorPhone: phone,
        requirementId: loop.followupRequirementId ?? null,
        brief: facts,
        status: 'awaiting_call',
      });
      if (step.callKind === 'booking' && loop.followupRequirementId) {
        // The order names the performer: record that routing so the ED routing
        // stage never books this requirement a second time.
        await deps.markRequirementRoutedToOrder(
          loop.followupRequirementId,
          request.id,
          { source: 'ehr_order', destinationLabel: labels.place ?? null, schedulingMode: 'coordinator_call', careLoopId: loop.id, at: now.toISOString() },
          now
        );
      }
      await attempt(deps, loop.id, 'third_party_call', 'call_requested', now, recheck, { note: step.purpose, coordinatorRequestId: request.id });
      await moveTo(deps, loop.id, 'waiting_external', now, { nextCheckAt: recheck });
      void deps.ledger.logCareLoopAction({
        patientId: patient.id,
        loopId: loop.id,
        at: now,
        kind: 'routed',
        summary: `Calling ${labels.place ?? (step.callKind === 'transport' ? wc.rideLine?.label : null) ?? 'the office'} about: ${loopTitle(loop)}.`,
        outcome: 'pending_verification',
      });
      return;
    }

    case 'propose': {
      const id = await deps.ledger.logCareLoopProposal({ patientId: patient.id, loopId: loop.id, action: step.action, summary: proposalSummary(step.action, loop) });
      if (!id) {
        await attempt(deps, loop.id, 'propose', 'not_recorded', now, new Date(now.getTime() + HOUR));
        return;
      }
      const patch: Record<string, unknown> = { proposalActionId: id };
      if (step.action === 'pa_submit') patch.pa = { status: 'awaiting_approval' };
      if (step.action === 'records_send') patch.records = { sendProposed: true };
      if (step.action === 'referral_resend') patch.referral = { resendProposed: true };
      await deps.state.updateLoopDetails({ loopId: loop.id, patch, at: now });
      await attempt(deps, loop.id, 'propose', step.action, now, recheck);
      return;
    }

    case 'patient_agenda': {
      await deps.state.updateLoopDetails({ loopId: loop.id, patch: { ask: { key: step.askKey, urgency: step.urgency, askedAt: now.toISOString() } }, at: now });
      await deps.state.recordPatientAsk({ loopId: loop.id, at: now });
      let outcome = 'agenda_only';
      if (step.urgency === 'within_24h') {
        if (hold) outcome = 'outreach_hold';
        else {
          const next = await deps.findNextTouchpointAt(patient.id, now);
          if (!next || next.getTime() > now.getTime() + TOUCHPOINT_LOOKAHEAD_MS) {
            outcome = `touchpoint_${await deps.addPatientCheckTouchpoint(patient.id, new Date(now.getTime() + 2 * HOUR))}`;
          } else outcome = 'contact_already_due';
        }
      }
      await attempt(deps, loop.id, 'patient_agenda', `${step.askKey}:${outcome}`, now, recheck);
      return;
    }

    case 'spawn_loop': {
      await deps.state.createLoopFromSpec({
        patientId: patient.id,
        organizationId: loop.organizationId,
        ehrEncounterId: loop.ehrEncounterId,
        episodeKey: loop.episodeKey,
        specKey: step.specKey,
        kind: step.kind,
        titleKey: `care_loop.${step.kind}`,
        titleParams: loop.titleParams ?? {},
        dueBy: loop.dueBy,
        nextCheckAt: now,
        source: 'heather',
        externalRef: loop.externalRef,
        followupRequirementId: loop.followupRequirementId,
        details: {
          ...(loop.details.labels ? { labels: loop.details.labels } : {}),
          ...(loop.details.counterpartPhone ? { counterpartPhone: loop.details.counterpartPhone } : {}),
          ...(loop.details.counterpartRole ? { counterpartRole: loop.details.counterpartRole } : {}),
          referral: {},
        },
      });
      await attempt(deps, loop.id, 'spawn_loop', step.kind, now, recheck);
      return;
    }

    case 'route':
      await deps.routeRequirements(patient.id, now);
      await attempt(deps, loop.id, 'route', 'requested', now, new Date(now.getTime() + HOUR));
      return;

    case 'handoff': {
      const id = await deps.ledger.logCareLoopHandoff({
        patientId: patient.id,
        loopId: loop.id,
        reason: step.exception,
        summary: handoffSummary(step, loop),
        vars: { item: step.item, outcome: step.outcome, requirement: step.item },
        at: now,
      });
      if (!id) {
        await attempt(deps, loop.id, 'handoff', 'not_recorded', now, new Date(now.getTime() + HOUR));
        return;
      }
      if (await moveTo(deps, loop.id, 'handed_off', now, { reason: step.exception, handoffActionId: id })) {
        // C7.3: the same handoff as a Task in the EHR. Fire-and-forget; never blocks the sweep.
        void deps.writeHandoffTask?.(loop, step.exception, handoffSummary(step, loop), now)?.catch(() => undefined);
      }
      return;
    }

    case 'close': {
      const target = step.verifiedBy === 'patient_report' ? 'closed_reported' : 'closed_verified';
      const ok = await moveTo(deps, loop.id, target, now, {
        closure: { verifiedBy: step.verifiedBy, evidenceKey: step.evidenceKey, at: now.toISOString() },
        actor: { type: step.verifiedBy === 'care_team' ? 'care_team' : 'heather' },
      });
      if (ok) {
        void deps.ledger.logCareLoopAction({
          patientId: patient.id,
          loopId: loop.id,
          at: now,
          kind: target === 'closed_verified' ? 'verified' : 'closed',
          summary: closeSummary(step, loop),
          outcome: target === 'closed_verified' ? 'verified' : 'done',
        });
      } else {
        await attempt(deps, loop.id, 'close', 'refused', now, recheck);
      }
      return;
    }
  }
}

export async function runCareLoopSweep(params: { now: Date; limit?: number }, depsOverride: Partial<CareLoopWorkerDeps> = {}): Promise<CareLoopSweepSummary> {
  const summary: CareLoopSweepSummary = { due: 0, claimed: 0, steps: {}, errors: 0 };
  try {
    const deps = { ...(await defaultCareLoopWorkerDeps()), ...depsOverride } as CareLoopWorkerDeps;
    if (!deps.isEnabled()) return { ...summary, skipped: 'flag_off' };
    const now = params.now;
    const limit = params.limit ?? 20;

    // Approved one-tap proposals first, so an approval from a minute ago lands this pass.
    summary.proposals = await deps.executeProposals(now).catch((error) => {
      logger.error('Care-loop proposals pass failed', error);
      return undefined;
    });

    const hold = await deps.isOutreachOnHold();
    const orgEnabled = new Map<string, boolean>();
    const due = await deps.listDue(now, limit * 3);
    summary.due = due.length;
    for (const candidate of due) {
      if (summary.claimed >= limit) break;
      if (!orgEnabled.has(candidate.organizationId)) orgEnabled.set(candidate.organizationId, await deps.isCareLoopsOrg(candidate.organizationId));
      if (!orgEnabled.get(candidate.organizationId)) continue;
      const loop = await deps.claim(candidate, new Date(now.getTime() + LEASE_MS));
      if (!loop) continue;
      summary.claimed += 1;
      try {
        const patient = await deps.getPatient(loop.patientId);
        if (!patient || patient.optOutAt) {
          await attempt(deps, loop.id, 'skip', 'patient_unavailable', now, new Date(now.getTime() + 24 * HOUR));
          continue;
        }
        const wc = await buildLoopWorkContext(loop, patient, deps);
        const step = decideNextLoopStep(ladderLoop(loop), wc.ctx, now);
        await execute(step, loop, patient, wc, deps, now, hold);
        summary.steps[step.type] = (summary.steps[step.type] ?? 0) + 1;
      } catch (error) {
        summary.errors += 1;
        logger.error('Care loop step failed', error, { loopId: loop.id, kind: loop.kind });
        await attempt(deps, loop.id, 'error', 'step_failed', now, new Date(now.getTime() + HOUR)).catch(() => undefined);
      }
    }
  } catch (error) {
    summary.errors += 1;
    logger.error('Care-loop sweep failed', error);
  }
  return summary;
}
