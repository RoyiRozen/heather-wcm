/**
 * Adaptation Rules Engine
 * Dynamically adjusts outreach cadence based on patient risk and engagement
 * 
 * Rules are transparent and auditable - each decision is logged with reasoning
 */

import { createLogger } from '../../common/src/logger';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { devPatientTestingRepository } from '../../storage/src/repositories/dev-patient-testing-repository';
import { interactionChecklistRepository } from '../../storage/src/repositories/interaction-checklist-repository';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';
import {
  getTouchpointDefinition,
  type ScheduledTouchpointDefinitionSnapshot,
} from '../../storage/src/lib/protocol-graph';
import type {
  PatientProtocol,
  ProtocolTouchpoint,
  InteractionSeverity,
} from '../../storage/src/schema';

const logger = createLogger('adaptation-rules');

export interface AdaptationApplyContext {
  scheduledTouchpointId?: string;
  patientId?: string;
}

interface AdaptationAppliedRecord {
  rule: string;
  action: AdaptationDecision['action'];
  at: string;
}

// =============================================================================
// TYPES
// =============================================================================

export interface AdaptationDecision {
  action: 'proceed' | 'skip' | 'escalate_cadence' | 'add_touchpoint' | 'flag_for_cm';
  reason: string;
  details: Record<string, unknown>;
}

export interface PatientEngagementMetrics {
  recentScores: number[];           // Last N interaction scores
  consecutiveNoAnswer: number;       // Consecutive no-answer attempts
  averageEngagement: number;         // 0-100
  riskLevel: InteractionSeverity;
  lastInteractionDate?: Date;
  daysSinceLastContact: number;
}

export type AdaptationTouchpointRef = Pick<
  ScheduledTouchpointDefinitionSnapshot,
  'id' | 'purpose'
>;

export interface AdaptationContext {
  protocol: PatientProtocol;
  touchpoint: AdaptationTouchpointRef;
  metrics: PatientEngagementMetrics;
}

// =============================================================================
// THRESHOLDS (transparent, adjustable)
// =============================================================================

export const ADAPTATION_THRESHOLDS = {
  // Engagement thresholds
  LOW_ENGAGEMENT_THRESHOLD: 50,           // Below this = low engagement
  CRITICAL_ENGAGEMENT_THRESHOLD: 30,      // Below this = critical concern
  
  // No-answer escalation
  CONSECUTIVE_NO_ANSWER_WARNING: 2,       // Trigger extra touchpoint
  CONSECUTIVE_NO_ANSWER_CM_FLAG: 3,       // Flag for care manager
  
  // Score thresholds
  LOW_SCORE_EXTRA_TOUCHPOINT: 40,         // Add extra touchpoint if score below
  RED_SEVERITY_FAST_TRACK: true,          // Fast-track if severity is red
  
  // Timing
  URGENT_FOLLOW_UP_HOURS: 24,             // Hours for urgent follow-up
  EXTRA_TOUCHPOINT_DAYS: 1,               // Days offset for extra touchpoint
  
  // Success thresholds
  HIGH_ENGAGEMENT_THRESHOLD: 80,          // Consider reducing cadence
  CONSECUTIVE_GREEN_TO_REDUCE: 3,         // N consecutive green before reducing
} as const;

// =============================================================================
// RULE FUNCTIONS
// =============================================================================

/**
 * Evaluate engagement metrics for a patient
 */
export async function evaluateEngagement(
  _patientId: string,
  patientProtocolId: string
): Promise<PatientEngagementMetrics> {
  const checklists = await interactionChecklistRepository.findByPatientProtocolId(patientProtocolId);
  
  // Sort by date, most recent first
  const sorted = [...checklists].sort((a, b) => 
    new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
  );
  
  // Recent scores (last 5)
  const recentScores = sorted
    .slice(0, 5)
    .map(c => parseFloat(c.overallScore || '0'));
  
  // Count consecutive no-answers
  let consecutiveNoAnswer = 0;
  for (const checklist of sorted) {
    if (checklist.outcome === 'no_answer' || checklist.outcome === 'voicemail') {
      consecutiveNoAnswer++;
    } else {
      break;
    }
  }
  
  // Average engagement (based on outcomes)
  const engagementScores: number[] = sorted.slice(0, 10).map(c => {
    switch (c.outcome) {
      case 'completed': return 100;
      case 'partial': return 60;
      case 'escalated': return 80;
      case 'voicemail': return 30;
      case 'refused': return 10;
      case 'no_answer':
      default: return 0;
    }
  });
  const averageEngagement = engagementScores.length > 0
    ? engagementScores.reduce((a, b) => a + b, 0) / engagementScores.length
    : 50;
  
  // Determine risk level
  let riskLevel: InteractionSeverity = 'green';
  const recentSeverities = sorted.slice(0, 3).map(c => c.severity);
  if (recentSeverities.includes('red')) {
    riskLevel = 'red';
  } else if (recentSeverities.filter(s => s === 'yellow').length >= 2) {
    riskLevel = 'yellow';
  }
  
  // Days since last contact
  const lastContact = sorted.find(c => 
    c.outcome && !['no_answer', 'voicemail'].includes(c.outcome)
  );
  const daysSinceLastContact = lastContact
    ? Math.floor((Date.now() - new Date(lastContact.startedAt).getTime()) / (1000 * 60 * 60 * 24))
    : 999;
  
  return {
    recentScores,
    consecutiveNoAnswer,
    averageEngagement,
    riskLevel,
    lastInteractionDate: sorted[0]?.startedAt,
    daysSinceLastContact,
  };
}

/**
 * Main adaptation rule evaluation
 * Returns a decision about how to proceed with a touchpoint
 */
export function evaluateAdaptationRules(context: AdaptationContext): AdaptationDecision {
  const { protocol, touchpoint, metrics } = context;
  
  logger.info('Evaluating adaptation rules', {
    patientProtocolId: protocol.id,
    touchpointId: touchpoint.id,
    metrics: {
      consecutiveNoAnswer: metrics.consecutiveNoAnswer,
      averageEngagement: metrics.averageEngagement,
      riskLevel: metrics.riskLevel,
    },
  });

  // Rule 1: Red severity fast-track
  if (metrics.riskLevel === 'red') {
    return {
      action: 'add_touchpoint',
      reason: 'Patient has red severity - adding urgent follow-up touchpoint',
      details: {
        rule: 'red_severity_fast_track',
        urgency: 'high',
        suggestedOffset: ADAPTATION_THRESHOLDS.URGENT_FOLLOW_UP_HOURS / 24,
      },
    };
  }

  // Rule 2: Too many consecutive no-answers → flag for CM
  if (metrics.consecutiveNoAnswer >= ADAPTATION_THRESHOLDS.CONSECUTIVE_NO_ANSWER_CM_FLAG) {
    return {
      action: 'flag_for_cm',
      reason: `Patient unreachable for ${metrics.consecutiveNoAnswer} consecutive attempts - flagging for care manager outreach`,
      details: {
        rule: 'consecutive_no_answer_cm',
        attempts: metrics.consecutiveNoAnswer,
        daysSinceContact: metrics.daysSinceLastContact,
      },
    };
  }

  // Rule 3: Multiple no-answers → escalate cadence
  if (metrics.consecutiveNoAnswer >= ADAPTATION_THRESHOLDS.CONSECUTIVE_NO_ANSWER_WARNING) {
    return {
      action: 'escalate_cadence',
      reason: `${metrics.consecutiveNoAnswer} consecutive no-answers - trying different time/channel`,
      details: {
        rule: 'consecutive_no_answer_warning',
        attempts: metrics.consecutiveNoAnswer,
        suggestion: 'Try calling at different time or use SMS',
      },
    };
  }

  // Rule 4: Very low recent scores → add extra touchpoint
  const avgRecentScore = metrics.recentScores.length > 0
    ? metrics.recentScores.reduce((a, b) => a + b, 0) / metrics.recentScores.length
    : 100;
  
  if (avgRecentScore < ADAPTATION_THRESHOLDS.LOW_SCORE_EXTRA_TOUCHPOINT) {
    return {
      action: 'add_touchpoint',
      reason: `Recent average score (${avgRecentScore.toFixed(0)}) below threshold - adding support touchpoint`,
      details: {
        rule: 'low_score_extra',
        averageScore: avgRecentScore,
        threshold: ADAPTATION_THRESHOLDS.LOW_SCORE_EXTRA_TOUCHPOINT,
      },
    };
  }

  // Rule 5: Critical low engagement
  if (metrics.averageEngagement < ADAPTATION_THRESHOLDS.CRITICAL_ENGAGEMENT_THRESHOLD) {
    return {
      action: 'flag_for_cm',
      reason: `Critically low engagement (${metrics.averageEngagement.toFixed(0)}%) - needs care manager intervention`,
      details: {
        rule: 'critical_engagement',
        engagement: metrics.averageEngagement,
        threshold: ADAPTATION_THRESHOLDS.CRITICAL_ENGAGEMENT_THRESHOLD,
      },
    };
  }

  // Rule 6: Low engagement → escalate cadence
  if (metrics.averageEngagement < ADAPTATION_THRESHOLDS.LOW_ENGAGEMENT_THRESHOLD) {
    return {
      action: 'escalate_cadence',
      reason: `Low engagement (${metrics.averageEngagement.toFixed(0)}%) - consider more frequent touchpoints`,
      details: {
        rule: 'low_engagement',
        engagement: metrics.averageEngagement,
        threshold: ADAPTATION_THRESHOLDS.LOW_ENGAGEMENT_THRESHOLD,
      },
    };
  }

  // Default: proceed normally
  return {
    action: 'proceed',
    reason: 'Patient engagement within normal range - proceeding with scheduled touchpoint',
    details: {
      rule: 'normal_proceed',
      engagement: metrics.averageEngagement,
      riskLevel: metrics.riskLevel,
    },
  };
}

/**
 * Check if we should reduce cadence for a high-performing patient
 * (Optional optimization - less frequent touchpoints if doing well)
 */
export function shouldReduceCadence(metrics: PatientEngagementMetrics): boolean {
  if (metrics.averageEngagement < ADAPTATION_THRESHOLDS.HIGH_ENGAGEMENT_THRESHOLD) {
    return false;
  }
  
  if (metrics.riskLevel !== 'green') {
    return false;
  }
  
  // Check for consecutive green scores
  const consecutiveGreen = metrics.recentScores.filter(s => s >= 70).length;
  return consecutiveGreen >= ADAPTATION_THRESHOLDS.CONSECUTIVE_GREEN_TO_REDUCE;
}

// =============================================================================
// ADAPTATION ACTIONS
// =============================================================================

const ADAPTATION_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

function getAdaptationRuleKey(decision: AdaptationDecision): string {
  return String(decision.details.rule || decision.action);
}

function readAdaptationHistory(result: unknown): AdaptationAppliedRecord[] {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return [];
  }
  const history = (result as Record<string, unknown>).adaptationApplied;
  if (!Array.isArray(history)) {
    return [];
  }
  return history.filter(
    (entry): entry is AdaptationAppliedRecord =>
      !!entry &&
      typeof entry === 'object' &&
      typeof (entry as AdaptationAppliedRecord).rule === 'string' &&
      typeof (entry as AdaptationAppliedRecord).action === 'string' &&
      typeof (entry as AdaptationAppliedRecord).at === 'string'
  );
}

async function hasRecentAdaptationApplication(
  patientProtocolId: string,
  ruleKey: string,
  scheduledTouchpointId?: string
): Promise<boolean> {
  const cutoff = Date.now() - ADAPTATION_DEDUP_WINDOW_MS;

  if (scheduledTouchpointId) {
    const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocolId);
    const current = touchpoints.find((tp) => tp.id === scheduledTouchpointId);
    const history = readAdaptationHistory(current?.result);
    if (
      history.some(
        (entry) => entry.rule === ruleKey && new Date(entry.at).getTime() >= cutoff
      )
    ) {
      return true;
    }
  }

  const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocolId);
  for (const touchpoint of touchpoints) {
    const history = readAdaptationHistory(touchpoint.result);
    if (
      history.some(
        (entry) => entry.rule === ruleKey && new Date(entry.at).getTime() >= cutoff
      )
    ) {
      return true;
    }
  }

  return false;
}

async function recordAdaptationApplication(
  patientProtocolId: string,
  decision: AdaptationDecision,
  scheduledTouchpointId?: string
): Promise<void> {
  const record: AdaptationAppliedRecord = {
    rule: getAdaptationRuleKey(decision),
    action: decision.action,
    at: new Date().toISOString(),
  };

  const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocolId);
  const anchorId =
    scheduledTouchpointId ||
    touchpoints.find((tp) => tp.status === 'pending')?.id ||
    touchpoints[touchpoints.length - 1]?.id;

  if (!anchorId) {
    return;
  }

  const anchor = touchpoints.find((tp) => tp.id === anchorId);
  const existingHistory = readAdaptationHistory(anchor?.result);

  await patientProtocolRepository.mergeTouchpointResult(anchorId, {
    adaptationApplied: [...existingHistory, record],
  });
}

async function hasPendingAdaptationTouchpoint(
  patientProtocolId: string,
  purposePrefix: string
): Promise<boolean> {
  const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocolId);
  return touchpoints.some((tp) => {
    if (tp.status !== 'pending') return false;
    const definition = getTouchpointDefinition(tp);
    return definition.purpose.startsWith(purposePrefix);
  });
}

/**
 * Apply an adaptation decision
 * Returns any new touchpoints created or actions taken
 */
export async function applyAdaptation(
  patientProtocolId: string,
  decision: AdaptationDecision,
  ctx: AdaptationApplyContext = {}
): Promise<{ success: boolean; actions: string[] }> {
  const actions: string[] = [];
  const ruleKey = getAdaptationRuleKey(decision);

  logger.info('Applying adaptation decision', {
    patientProtocolId,
    action: decision.action,
    reason: decision.reason,
    rule: ruleKey,
    scheduledTouchpointId: ctx.scheduledTouchpointId,
  });

  const protocol = await patientProtocolRepository.findById(patientProtocolId);
  const patientId = ctx.patientId || protocol?.patientId;

  // Adaptive follow-ups are scheduled relative to the patient's OWN clock. In
  // production this is real wall-clock time (a real patient has no override), so
  // behaviour is unchanged. Under a dev fast-forward the sim clock is used, so a
  // follow-up lands on the simulated day rather than real "today"; rows CREATED
  // this way are tagged so resetting the clock can cancel them.
  const simOverride = patientId
    ? await devPatientTestingRepository.getTimeOverride(patientId).catch(() => null)
    : null;
  const baseNow = simOverride?.simulatedNow ?? new Date();
  const underSimClock = Boolean(simOverride?.simulatedNow);

  if (
    decision.action !== 'proceed' &&
    decision.action !== 'skip' &&
    (await hasRecentAdaptationApplication(
      patientProtocolId,
      ruleKey,
      ctx.scheduledTouchpointId
    ))
  ) {
    actions.push(`Skipped duplicate adaptation for rule ${ruleKey} within 24h`);
    return { success: true, actions };
  }

  switch (decision.action) {
    case 'proceed':
      actions.push('Proceeding with normal touchpoint execution');
      break;

    case 'skip':
      if (ctx.scheduledTouchpointId) {
        await patientProtocolRepository.skipTouchpoint(
          ctx.scheduledTouchpointId,
          decision.reason
        );
        actions.push('Skipped touchpoint as per adaptation rules');
      } else {
        actions.push('Skip requested but no scheduled touchpoint ID provided');
      }
      break;

    case 'escalate_cadence': {
      const ready = await patientProtocolRepository.findReadyTouchpoints(
        patientProtocolId,
        new Date(baseNow.getTime() + 7 * 24 * 60 * 60 * 1000)
      );
      const nextPending = ready.find(
        (entry) => entry.scheduledTouchpoint.id !== ctx.scheduledTouchpointId
      );

      if (nextPending) {
        const newTime = new Date(baseNow.getTime() + 4 * 60 * 60 * 1000);
        await patientProtocolRepository.rescheduleTouchpoint(
          nextPending.scheduledTouchpoint.id,
          newTime
        );
        actions.push(
          `Rescheduled next touchpoint to ${newTime.toISOString()}: ${decision.reason}`
        );
      } else if (patientId) {
        const smsTime = new Date(baseNow.getTime() + 30 * 60 * 1000);
        await patientProtocolRepository.addTouchpointToProtocol(patientProtocolId, {
          channel: 'sms',
          scheduledAt: smsTime,
          purpose: `adaptation_${ruleKey}`,
          messageTemplate:
            'Hi! We tried reaching you for your heart failure check-in. Reply with a good time to call, or call us back when you can.',
          simClockCreated: underSimClock,
        });
        actions.push(`Added SMS retry touchpoint at ${smsTime.toISOString()}`);
      } else {
        actions.push(`Cadence escalation recommended: ${decision.reason}`);
      }
      await recordAdaptationApplication(
        patientProtocolId,
        decision,
        ctx.scheduledTouchpointId
      );
      break;
    }

    case 'add_touchpoint': {
      const offsetDays =
        (decision.details.suggestedOffset as number) ||
        ADAPTATION_THRESHOLDS.EXTRA_TOUCHPOINT_DAYS;
      const urgency = decision.details.urgency as string | undefined;
      const purpose = `adaptation_${ruleKey}`;
      const offsetMs =
        urgency === 'high'
          ? ADAPTATION_THRESHOLDS.URGENT_FOLLOW_UP_HOURS * 60 * 60 * 1000
          : offsetDays * 24 * 60 * 60 * 1000;
      const scheduledAt = new Date(baseNow.getTime() + offsetMs);
      const channel = urgency === 'high' ? 'call' : 'call';

      if (!(await hasPendingAdaptationTouchpoint(patientProtocolId, purpose))) {
        await patientProtocolRepository.addTouchpointToProtocol(patientProtocolId, {
          channel,
          scheduledAt,
          purpose,
          promptOverride: decision.reason,
          simClockCreated: underSimClock,
        });
        actions.push(`Created extra ${channel} touchpoint at ${scheduledAt.toISOString()}`);
      } else {
        actions.push(`Extra touchpoint already pending for ${purpose}`);
      }

      await recordAdaptationApplication(
        patientProtocolId,
        decision,
        ctx.scheduledTouchpointId
      );
      break;
    }

    case 'flag_for_cm': {
      if (patientId) {
        const existing = await pendingItemRepository.findByPatientIdAndStatus(
          patientId,
          'pending'
        );
        const duplicate = existing.some(
          (item) =>
            item.itemType === 'follow_up_call' &&
            item.description === decision.reason &&
            Date.now() - new Date(item.createdAt).getTime() < ADAPTATION_DEDUP_WINDOW_MS
        );

        if (!duplicate) {
          await pendingItemRepository.create({
            patientId,
            itemType: 'follow_up_call',
            description: decision.reason,
            status: 'pending',
          });
          actions.push(`Created care manager pending item: ${decision.reason}`);
        } else {
          actions.push('Care manager flag already pending for this reason');
        }
      } else {
        actions.push(`Flagged for care manager: ${decision.reason}`);
      }

      await recordAdaptationApplication(
        patientProtocolId,
        decision,
        ctx.scheduledTouchpointId
      );
      break;
    }
  }

  return { success: true, actions };
}

// =============================================================================
// MAIN INTERFACE
// =============================================================================

/**
 * Check adaptation rules before executing a touchpoint
 * Returns whether to proceed and any actions to take
 */
/**
 * Pilot P1: adaptation rules are DISABLED in study posture (FEATURE_PILOT_MODE)
 * unless explicitly re-enabled with FEATURE_PROTOCOL_ADAPTATION=true. The IRB
 * validation study requires deterministic, documentable protocol execution —
 * the approved cadence must not self-modify mid-study. Outside pilot mode,
 * behavior is unchanged (adaptation on).
 */
function adaptationRulesEnabled(): boolean {
  const truthy = new Set(['1', 'true', 'yes', 'on']);
  const pilotMode = truthy.has((process.env.FEATURE_PILOT_MODE ?? '').trim().toLowerCase());
  const explicitlyEnabled = truthy.has(
    (process.env.FEATURE_PROTOCOL_ADAPTATION ?? '').trim().toLowerCase()
  );
  if (pilotMode && !explicitlyEnabled) return false;
  return true;
}

export async function checkAdaptationBeforeExecution(
  patientId: string,
  patientProtocolId: string,
  touchpoint: AdaptationTouchpointRef,
  scheduledTouchpointId?: string
): Promise<{
  shouldProceed: boolean;
  decision: AdaptationDecision;
  actions: string[];
}> {
  if (!adaptationRulesEnabled()) {
    return {
      shouldProceed: true,
      decision: {
        action: 'proceed',
        reason: 'Adaptation rules disabled (pilot mode: deterministic protocol execution)',
        details: {},
      },
      actions: [],
    };
  }

  try {
    // Get protocol
    const protocol = await patientProtocolRepository.findById(patientProtocolId);
    if (!protocol) {
      return {
        shouldProceed: true, // Default to proceed if no protocol found
        decision: {
          action: 'proceed',
          reason: 'Protocol not found - proceeding with default behavior',
          details: {},
        },
        actions: [],
      };
    }

    // Evaluate engagement
    const metrics = await evaluateEngagement(patientId, patientProtocolId);
    
    // Build context and evaluate rules
    const context: AdaptationContext = {
      protocol,
      touchpoint,
      metrics,
    };
    
    const decision = evaluateAdaptationRules(context);
    
    // Apply adaptation
    const { actions } = await applyAdaptation(patientProtocolId, decision, {
      scheduledTouchpointId,
      patientId,
    });
    
    // Determine if we should proceed
    const shouldProceed =
      decision.action === 'proceed' ||
      decision.action === 'escalate_cadence' ||
      decision.action === 'add_touchpoint';
    
    logger.info('Adaptation check complete', {
      patientId,
      patientProtocolId,
      scheduledTouchpointId,
      decision: decision.action,
      rule: decision.details.rule,
      shouldProceed,
    });
    
    return { shouldProceed, decision, actions };
  } catch (error) {
    logger.error('Error in adaptation check', {
      patientId,
      patientProtocolId,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    
    // Default to proceed on error
    return {
      shouldProceed: true,
      decision: {
        action: 'proceed',
        reason: 'Error in adaptation check - defaulting to proceed',
        details: { error: true },
      },
      actions: [],
    };
  }
}

/**
 * Generate adaptation report for a protocol
 * Useful for dashboards and care manager review
 */
export async function generateAdaptationReport(
  patientProtocolId: string
): Promise<{
  metrics: PatientEngagementMetrics;
  recommendation: AdaptationDecision;
  shouldReduceCadence: boolean;
  history: Array<{ date: Date; outcome: string; score: number }>;
}> {
  const protocol = await patientProtocolRepository.findById(patientProtocolId);
  if (!protocol) {
    throw new Error(`Protocol not found: ${patientProtocolId}`);
  }

  const metrics = await evaluateEngagement(protocol.patientId, patientProtocolId);
  const checklists = await interactionChecklistRepository.findByPatientProtocolId(patientProtocolId);
  
  // Create dummy touchpoint for evaluation
  const dummyTouchpoint = { id: 'report', purpose: 'evaluation' } as ProtocolTouchpoint;
  
  const recommendation = evaluateAdaptationRules({
    protocol,
    touchpoint: dummyTouchpoint,
    metrics,
  });
  
  const history = checklists
    .slice(0, 10)
    .map(c => ({
      date: c.startedAt,
      outcome: c.outcome || 'unknown',
      score: parseFloat(c.overallScore || '0'),
    }));

  return {
    metrics,
    recommendation,
    shouldReduceCadence: shouldReduceCadence(metrics),
    history,
  };
}

export { ADAPTATION_THRESHOLDS as thresholds };

