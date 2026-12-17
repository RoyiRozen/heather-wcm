/**
 * Cadence TIER autopilot (2026-08-20, per Royi's explicit authorization).
 *
 * Tier proposals (propose_tier_up / propose_tier_down) used to be
 * suggestion-only: even after a clinician clicked Accept, the actual move
 * between the HF cascade tiers (hf_postdischarge_low | _standard | _high) was
 * a manual protocol reassignment nobody performed in code. Above a HIGH
 * conviction bar the reasoner now DECIDES: the patient is reassigned to the
 * target tier's template automatically, day-aligned to the original protocol
 * start so the cascade continues rather than restarting at day 0.
 *
 * Safety posture:
 * - Higher conviction bar than calendar moves (default 0.90 vs 0.80),
 *   env-tunable via CADENCE_TIER_AUTOPILOT_MIN_CONFIDENCE.
 * - CADENCE_TIER_AUTOPILOT=false is the escape hatch (default ON).
 * - Disabled under FEATURE_PILOT_MODE: the IRB posture requires cadence
 *   acceptance to be a documented human action.
 * - tier_down (LESS surveillance) additionally requires no escalation for the
 *   patient in the last 72 hours — reducing contact right after an alert is
 *   the dangerous direction. tier_up (MORE calls) has no such hold.
 * - Only applies when the patient's active protocol IS a cascade tier
 *   (template.escalationRules.hfCascade.tier); anything else stays a proposal.
 * - The same mechanism backs the clinician's Accept button, so a human accept
 *   now actually performs the move instead of leaving a manual todo.
 */

import { createLogger } from '../../common/src/logger';
import { isClinicalStudioPatient } from '../../storage/src/lib/clinical-studio-patient';
import { cadenceRecommendationRepository } from '../../storage/src/repositories/cadence-recommendation-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { protocolTemplateRepository } from '../../storage/src/repositories/protocol-template-repository';
import type { CadenceRecommendation } from '../../storage/src/schema';

const logger = createLogger('cadence-tier-autopilot');

export type CascadeTier = 'low' | 'standard' | 'high';
const TIER_ORDER: CascadeTier[] = ['low', 'standard', 'high'];
const TIER_PRESET_KEY = (tier: CascadeTier) => `hf_postdischarge_${tier}`;

/** No-escalation hold before an autonomous tier_down (less surveillance). */
const TIER_DOWN_ESCALATION_HOLD_MS = 72 * 60 * 60 * 1000;

export const DEFAULT_TIER_AUTOPILOT_MIN_CONFIDENCE = 0.9;

export function getTierAutopilotMinConfidence(): number {
  const raw = Number.parseFloat(process.env.CADENCE_TIER_AUTOPILOT_MIN_CONFIDENCE ?? '');
  if (Number.isFinite(raw) && raw > 0 && raw <= 1) return raw;
  return DEFAULT_TIER_AUTOPILOT_MIN_CONFIDENCE;
}

export function isTierAutopilotEnabled(): boolean {
  // IRB determinism: in pilot posture, cadence acceptance must remain a
  // documented human action.
  if ((process.env.FEATURE_PILOT_MODE ?? '').trim().toLowerCase() === 'true') return false;
  return (process.env.CADENCE_TIER_AUTOPILOT ?? '').trim().toLowerCase() !== 'false';
}

function currentTierOf(escalationRules: unknown): CascadeTier | null {
  const tier = (escalationRules as { hfCascade?: { tier?: string } } | null)?.hfCascade?.tier;
  return tier === 'low' || tier === 'standard' || tier === 'high' ? tier : null;
}

export function targetTierFor(
  current: CascadeTier,
  recommendation: 'propose_tier_up' | 'propose_tier_down'
): CascadeTier | null {
  const index = TIER_ORDER.indexOf(current);
  const nextIndex = recommendation === 'propose_tier_up' ? index + 1 : index - 1;
  return TIER_ORDER[nextIndex] ?? null;
}

export type TierChangeOutcome =
  | { outcome: 'applied'; fromTier: CascadeTier; toTier: CascadeTier; patientProtocolId: string }
  | { outcome: 'skipped'; reason: string };

/**
 * Perform the tier move itself. Shared by the autonomous path (which gates on
 * conviction first) and the clinician Accept route (which is its own
 * authorization, so it skips the conviction gate but keeps the data guards).
 */
export async function applyTierChange(
  rec: CadenceRecommendation,
  options?: {
    /** 'autopilot' claims the row itself; 'clinician' rows are decided by the route. */
    initiatedBy: 'autopilot' | 'clinician';
    decidedByUserId?: string | null;
  }
): Promise<TierChangeOutcome> {
  const initiatedBy = options?.initiatedBy ?? 'autopilot';
  if (rec.recommendation !== 'propose_tier_up' && rec.recommendation !== 'propose_tier_down') {
    return { outcome: 'skipped', reason: 'not_a_tier_proposal' };
  }

  const patient = await patientRepository.findById(rec.patientId);
  if (!patient || patient.optOutAt) {
    return { outcome: 'skipped', reason: 'patient_missing_or_opted_out' };
  }
  // A Clinical Studio test patient sits on a deliberately silenced cascade (its
  // phone is a placeholder; the reviewer is dialed only via an explicit
  // override). A tier change would materialise a fresh, un-silenced schedule.
  if (isClinicalStudioPatient(patient)) {
    return { outcome: 'skipped', reason: 'clinical_studio_test_patient' };
  }

  // Never reduce surveillance close on the heels of an alert.
  if (rec.recommendation === 'propose_tier_down' && initiatedBy === 'autopilot') {
    const recent = await escalationRepository.findRecentForPatient({
      patientId: rec.patientId,
      since: new Date(Date.now() - TIER_DOWN_ESCALATION_HOLD_MS),
    });
    if (recent.length > 0) {
      return { outcome: 'skipped', reason: 'recent_escalation_blocks_tier_down' };
    }
  }

  const activeProtocols = await patientProtocolRepository.findActiveByPatientId(rec.patientId);
  const activeProtocol = activeProtocols[0] ?? null;
  if (!activeProtocol || activeProtocol.status !== 'active') {
    return { outcome: 'skipped', reason: 'no_active_protocol' };
  }

  const currentTemplate = await protocolTemplateRepository
    .findById(activeProtocol.templateId)
    .catch(() => undefined);
  const fromTier = currentTierOf(currentTemplate?.escalationRules ?? null);
  if (!fromTier) {
    return { outcome: 'skipped', reason: 'active_protocol_not_a_cascade_tier' };
  }

  const toTier = targetTierFor(fromTier, rec.recommendation);
  if (!toTier) {
    return { outcome: 'skipped', reason: `already_at_${fromTier}_tier` };
  }

  const targetTemplate = await protocolTemplateRepository.findByPresetKey(TIER_PRESET_KEY(toTier));
  const targetWithTouchpoints = targetTemplate
    ? await protocolTemplateRepository.findWithTouchpoints(targetTemplate.id)
    : null;
  if (!targetTemplate || !targetWithTouchpoints) {
    logger.error(
      'Tier change target template missing — run scripts/seed-protocol-presets.ts',
      new Error('missing tier template'),
      { presetKey: TIER_PRESET_KEY(toTier), patientId: rec.patientId }
    );
    return { outcome: 'skipped', reason: 'target_tier_template_missing' };
  }

  if (initiatedBy === 'autopilot') {
    const claimed = await cadenceRecommendationRepository.claimForApply(rec.id);
    if (!claimed) {
      return { outcome: 'skipped', reason: 'claim_lost_race' };
    }
  }

  // Day alignment: the new tier starts on the ORIGINAL protocol start date so
  // the patient continues at the same day-in-protocol; already-elapsed days
  // are cancelled below rather than fired late.
  const startDate = new Date(activeProtocol.startDate);
  const reasonText = `Cadence tier change ${fromTier} → ${toTier} (${initiatedBy}${
    initiatedBy === 'autopilot' ? `, confidence ${Number(rec.confidence ?? 0).toFixed(2)}` : ''
  }): ${rec.rationale ?? ''}`.slice(0, 500);

  await patientProtocolRepository.cancel(activeProtocol.id, reasonText);

  const newProtocol = await patientProtocolRepository.create({
    patientId: rec.patientId,
    templateId: targetTemplate.id,
    startDate,
    status: 'active',
    language: activeProtocol.language ?? 'en',
    anchorType: 'immediate',
    anchorDate: startDate,
    anchorConfirmed: true,
    triggerSource:
      initiatedBy === 'autopilot' ? 'cadence_tier_autopilot' : 'cadence_tier_clinician',
  });

  await patientProtocolRepository.scheduleTemplateTouchpoints(
    newProtocol.id,
    startDate,
    targetWithTouchpoints.template,
    targetWithTouchpoints.touchpoints
  );

  // Cancel the already-elapsed portion of the schedule (the scheduler would
  // never fire them — SCHEDULER_MAX_OVERDUE_MINUTES — but pending-forever rows
  // pollute every list and the protocol-end guardrail).
  const now = Date.now();
  const scheduled = await patientProtocolRepository
    .findScheduledTouchpoints(newProtocol.id)
    .catch(() => []);
  for (const touchpoint of scheduled) {
    if (touchpoint.status === 'pending' && new Date(touchpoint.scheduledAt).getTime() < now) {
      await patientProtocolRepository
        .cancelTouchpointIfPending(touchpoint.id)
        .catch(() => undefined);
    }
  }

  if (initiatedBy === 'autopilot') {
    await cadenceRecommendationRepository
      .finalizeApply(rec.id, {
        appliedAction: 'created',
        appliedTouchpointId: newProtocol.id,
        appliedScheduledAt: startDate,
        previousScheduledAt: null,
      })
      .catch(() => undefined);
  }

  logger.warn('Cadence tier change applied', {
    callflowEvent: 'cadence.tier.applied',
    recommendationId: rec.id,
    patientId: rec.patientId,
    fromTier,
    toTier,
    initiatedBy,
    confidence: Number(rec.confidence ?? 0),
    newPatientProtocolId: newProtocol.id,
  });

  return { outcome: 'applied', fromTier, toTier, patientProtocolId: newProtocol.id };
}

/**
 * The autonomous gate: apply a tier proposal when conviction clears the bar.
 * Returns 'applied' | 'skipped' the way the orchestrator expects.
 */
export async function maybeApplyTierChangeAutonomously(
  rec: CadenceRecommendation
): Promise<'applied' | 'skipped'> {
  if (!isTierAutopilotEnabled()) {
    logger.info('Tier autopilot disabled; tier proposal left for clinician review', {
      recommendationId: rec.id,
      patientId: rec.patientId,
    });
    return 'skipped';
  }

  const confidence = Number(rec.confidence ?? 0);
  const minConfidence = getTierAutopilotMinConfidence();
  if (!Number.isFinite(confidence) || confidence < minConfidence) {
    logger.info('Tier proposal below autonomous conviction bar; left for clinician review', {
      recommendationId: rec.id,
      patientId: rec.patientId,
      recommendation: rec.recommendation,
      confidence,
      minConfidence,
    });
    return 'skipped';
  }

  // A call that produced an escalation is handled by the escalation flow, not
  // by an autonomous cadence rewrite (same rule as the calendar autopilot).
  const escalations = await escalationRepository.findByTranscriptId(rec.sourceTranscriptId);
  if (escalations.length > 0) {
    logger.info('Tier autopilot skipped because the call produced an escalation', {
      recommendationId: rec.id,
      patientId: rec.patientId,
    });
    return 'skipped';
  }

  const result = await applyTierChange(rec, { initiatedBy: 'autopilot' });
  if (result.outcome === 'skipped') {
    logger.info('Tier autopilot skipped', {
      recommendationId: rec.id,
      patientId: rec.patientId,
      reason: result.reason,
    });
    return 'skipped';
  }
  return 'applied';
}
