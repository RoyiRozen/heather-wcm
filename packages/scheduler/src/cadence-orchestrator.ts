import { EventEmitter } from 'node:events';
import { createLogger } from '../../common/src/logger';
import { cadenceRecommendationRepository } from '../../storage/src/repositories/cadence-recommendation-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import type { CadenceRecommendation } from '../../storage/src/schema';
import { clampProposedAction } from './cadence-guardrails';
import { maybeApplyTierChangeAutonomously } from './cadence-tier-autopilot';

const logger = createLogger('cadence-orchestrator');

export function isCadenceAutopilotEnabled(): boolean {
  const value = (process.env.FEATURE_CADENCE_AUTOPILOT ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
}

/**
 * Conviction gate: autopilot only applies recommendations the reasoner holds
 * with strong conviction. Anything below the floor stays `proposed` — visible
 * on the dashboard as a pending suggestion the care team can apply manually.
 */
export const DEFAULT_AUTOPILOT_MIN_CONFIDENCE = 0.8;

export function getAutopilotMinConfidence(): number {
  const raw = Number.parseFloat(process.env.CADENCE_AUTOPILOT_MIN_CONFIDENCE ?? '');
  if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  return DEFAULT_AUTOPILOT_MIN_CONFIDENCE;
}

export interface CadenceAppliedEvent {
  recommendationId: string;
  patientId: string;
  patientFirstName: string | null;
  action: 'reschedule' | 'create';
  recommendation: string;
  targetAt: string | null;
  previousScheduledAt: string | null;
  rationale: string;
  confidence: number;
  createdAt: string;
}

export const cadenceOrchestratorEvents = new EventEmitter();

export async function applyCadenceRecommendation(
  rec: CadenceRecommendation
): Promise<'applied' | 'skipped' | 'expired'> {
  if (!isCadenceAutopilotEnabled()) return 'skipped';

  // Tier changes (2026-08-20, per Royi's explicit authorization): above the
  // HIGH conviction bar the reasoner DECIDES and the tier move is applied
  // autonomously; below it (or when the tier autopilot is disabled / pilot
  // posture) the row stays 'proposed' for clinician review as before.
  if (rec.recommendation === 'propose_tier_up' || rec.recommendation === 'propose_tier_down') {
    return maybeApplyTierChangeAutonomously(rec);
  }

  const confidence = Number(rec.confidence ?? 0);
  const minConfidence = getAutopilotMinConfidence();
  if (!Number.isFinite(confidence) || confidence < minConfidence) {
    logger.info('Cadence autopilot left low-conviction recommendation for care-team review', {
      recommendationId: rec.id,
      patientId: rec.patientId,
      recommendation: rec.recommendation,
      confidence,
      minConfidence,
    });
    return 'skipped';
  }

  const escalations = await escalationRepository.findByTranscriptId(rec.sourceTranscriptId);
  if (escalations.length > 0) {
    logger.info('Cadence autopilot skipped because the call produced an escalation', {
      recommendationId: rec.id,
      patientId: rec.patientId,
    });
    return 'skipped';
  }

  const patient = await patientRepository.findById(rec.patientId);
  if (!patient || patient.optOutAt) {
    logger.info('Cadence autopilot skipped for missing or opted-out patient', {
      recommendationId: rec.id,
      patientId: rec.patientId,
    });
    return 'skipped';
  }

  const nextCall = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(
    rec.patientId
  );
  const activeProtocols = nextCall
    ? [nextCall.patientProtocol]
    : await patientProtocolRepository.findActiveByPatientId(rec.patientId);
  const patientProtocol = nextCall?.patientProtocol ?? activeProtocols[0] ?? null;
  if (!patientProtocol || patientProtocol.status !== 'active') {
    logger.info('Cadence autopilot skipped because no active protocol was found', {
      recommendationId: rec.id,
      patientId: rec.patientId,
    });
    return 'skipped';
  }

  const previousNextAt = nextCall?.scheduledTouchpoint.scheduledAt
    ? new Date(nextCall.scheduledTouchpoint.scheduledAt)
    : null;
  // Protocol end = last scheduled touchpoint of this protocol instance; the
  // guardrail's "never push past protocol end" cap is unenforceable without it.
  const allTouchpoints = await patientProtocolRepository
    .findScheduledTouchpoints(patientProtocol.id)
    .catch(() => []);
  const lastTouchpointAt =
    allTouchpoints.length > 0
      ? allTouchpoints[allTouchpoints.length - 1].scheduledAt
      : null;
  // Weekly-floor context (doc 11 §3c): last executed contact + day-in-protocol.
  const lastContactMs = allTouchpoints.reduce<number | null>((latest, tp) => {
    if (!tp.executedAt) return latest;
    const executed = new Date(tp.executedAt).getTime();
    return latest === null || executed > latest ? executed : latest;
  }, null);
  const dayInProtocol = Math.max(
    0,
    Math.floor(
      (Date.now() - new Date(patientProtocol.startDate).getTime()) / (24 * 60 * 60 * 1000)
    )
  );
  const guardrail = clampProposedAction(rec.recommendation, {
    now: new Date(),
    nextTouchpointAt: previousNextAt,
    protocolStartDate: new Date(patientProtocol.startDate),
    protocolEndDate: lastTouchpointAt ? new Date(lastTouchpointAt) : null,
    lastContactAt: lastContactMs !== null ? new Date(lastContactMs) : null,
    dayInProtocol,
  });
  if (guardrail.action === 'none' || !guardrail.targetAt) {
    logger.info('Cadence autopilot guardrails selected no calendar action', {
      recommendationId: rec.id,
      patientId: rec.patientId,
      reasons: guardrail.reasons,
    });
    return 'skipped';
  }
  if (
    guardrail.action === 'reschedule' &&
    previousNextAt &&
    guardrail.targetAt.getTime() === previousNextAt.getTime()
  ) {
    // Clamping collapsed the change to the existing slot (e.g. pushing the
    // final protocol call) — nothing to apply, and no event worth emitting.
    logger.info('Cadence autopilot skipped no-op reschedule after clamping', {
      recommendationId: rec.id,
      patientId: rec.patientId,
      reasons: guardrail.reasons,
    });
    return 'skipped';
  }

  const claimed = await cadenceRecommendationRepository.claimForApply(rec.id);
  if (!claimed) {
    logger.info('Cadence autopilot claim lost benign race', {
      recommendationId: rec.id,
      patientId: rec.patientId,
    });
    return 'skipped';
  }

  let appliedAction: 'rescheduled' | 'created';
  let appliedTouchpointId: string;
  let previousScheduledAt: Date | null;

  const insertMove =
    rec.recommendation === 'add_recheck_tomorrow'
      ? { purpose: 'orchestrator_recheck', callVariant: 'recheck' }
      : rec.recommendation === 'add_med_change_safety'
        ? { purpose: 'med_change_safety', callVariant: 'med_change_safety' }
        : null;

  if (insertMove && guardrail.action === 'create') {
    // Insert moves ADD a call alongside the scheduled cadence — never
    // reschedule an existing slot (the guardrail already deduped).
    previousScheduledAt = null;
    const created = await patientProtocolRepository.addTouchpointToProtocol(patientProtocol.id, {
      channel: 'call',
      scheduledAt: guardrail.targetAt,
      purpose: insertMove.purpose,
      promptOverride: rec.rationale || undefined,
      callVariant: insertMove.callVariant,
    });
    appliedAction = 'created';
    appliedTouchpointId = created.id;
  } else if (guardrail.action === 'reschedule') {
    if (!nextCall) {
      await cadenceRecommendationRepository.markExpiredAfterFailedApply(
        rec.id,
        'The pending call was no longer available when cadence autopilot applied the change.'
      );
      return 'expired';
    }
    previousScheduledAt = new Date(nextCall.scheduledTouchpoint.scheduledAt);
    const rescheduled = await patientProtocolRepository.rescheduleTouchpointIfPending(
      nextCall.scheduledTouchpoint.id,
      guardrail.targetAt
    );
    if (!rescheduled) {
      await cadenceRecommendationRepository.markExpiredAfterFailedApply(
        rec.id,
        'The touchpoint was no longer pending when cadence autopilot attempted to reschedule it.'
      );
      return 'expired';
    }
    appliedAction = 'rescheduled';
    appliedTouchpointId = rescheduled.id;
  } else {
    const newlyScheduled =
      await patientProtocolRepository.findNextPendingCallTouchpointForPatient(rec.patientId);
    if (newlyScheduled) {
      previousScheduledAt = new Date(newlyScheduled.scheduledTouchpoint.scheduledAt);
      const rescheduled = await patientProtocolRepository.rescheduleTouchpointIfPending(
        newlyScheduled.scheduledTouchpoint.id,
        guardrail.targetAt
      );
      if (!rescheduled) {
        await cadenceRecommendationRepository.markExpiredAfterFailedApply(
          rec.id,
          'A concurrently-created touchpoint was no longer pending when cadence autopilot attempted to reschedule it.'
        );
        return 'expired';
      }
      appliedAction = 'rescheduled';
      appliedTouchpointId = rescheduled.id;
    } else {
      previousScheduledAt = null;
      const created = await patientProtocolRepository.addTouchpointToProtocol(patientProtocol.id, {
        channel: 'call',
        scheduledAt: guardrail.targetAt,
        purpose: 'orchestrator_followup',
      });
      appliedAction = 'created';
      appliedTouchpointId = created.id;
    }
  }

  await cadenceRecommendationRepository.finalizeApply(rec.id, {
    appliedAction,
    appliedTouchpointId,
    appliedScheduledAt: guardrail.targetAt,
    previousScheduledAt,
  });

  const event: CadenceAppliedEvent = {
    recommendationId: rec.id,
    patientId: rec.patientId,
    patientFirstName: patient.firstName ?? null,
    action: appliedAction === 'rescheduled' ? 'reschedule' : 'create',
    recommendation: rec.recommendation,
    targetAt: guardrail.targetAt.toISOString(),
    previousScheduledAt: previousScheduledAt?.toISOString() ?? null,
    rationale: rec.rationale,
    confidence: Number(rec.confidence ?? 0),
    createdAt: new Date().toISOString(),
  };
  cadenceOrchestratorEvents.emit('cadence:applied', event);
  logger.info('Cadence autopilot applied calendar change', {
    recommendationId: rec.id,
    patientId: rec.patientId,
    appliedAction,
    appliedTouchpointId,
    targetAt: event.targetAt,
  });
  return 'applied';
}
