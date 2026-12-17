/**
 * Interaction Scorer
 * Computes transparent, rule-based scores for conversation interactions
 * 
 * Scoring dimensions:
 * - Coverage: % of required checklist items completed
 * - Safety: Did escalation happen correctly when needed?
 * - Engagement: Patient responsiveness based on outcome
 * 
 * All rules are transparent and auditable - no "magic" numbers without documentation
 */

import { createLogger } from '../../common/src/logger';
import type {
  InteractionChecklist,
  ChecklistItemDefinition,
  CompletedChecklistItem,
  ScoreExplanation,
  InteractionOutcome,
  InteractionSeverity,
  MissingChecklistItem,
} from '../../storage/src/schema';

const logger = createLogger('interaction-scorer');

// =============================================================================
// TYPES
// =============================================================================

export interface InteractionScorecard {
  coverageScore: number;      // 0-100: % of required items completed
  safetyScore: number;        // 0-100: Escalation correctness
  engagementScore: number;    // 0-100: Patient responsiveness
  overallScore: number;       // 0-100: Weighted composite
  severity: InteractionSeverity;
  explanation: ScoreExplanation;
  missingItems: MissingChecklistItem[];
}

export interface ScoringContext {
  checklist: InteractionChecklist;
  escalationTriggered: boolean;
  escalationLevel?: 'moderate' | 'urgent' | 'emergency';
  redFlagsDetected: boolean;  // Were there symptoms that should have triggered escalation?
}

// =============================================================================
// SCORING WEIGHTS (documented and transparent)
// =============================================================================

/**
 * Weights for overall score calculation
 * Rationale:
 * - Coverage (50%): Primary goal is completing the checklist
 * - Safety (30%): Critical for patient safety
 * - Engagement (20%): Reflects patient participation
 */
export const SCORING_WEIGHTS = {
  coverage: 0.50,
  safety: 0.30,
  engagement: 0.20,
} as const;

/**
 * Engagement scores by outcome type
 * Rationale:
 * - Completed: Full conversation with all questions answered
 * - Partial: Some information gathered, but not all
 * - Escalated: Special case - engagement was good enough to detect issue
 * - Voicemail: Left message, some engagement attempted
 * - No answer: No patient contact achieved
 * - Refused: Patient actively declined
 */
export const ENGAGEMENT_SCORES: Record<InteractionOutcome, number> = {
  completed: 100,
  partial: 60,
  escalated: 80,  // Engagement was good enough to trigger safety action
  voicemail: 30,
  no_answer: 0,
  refused: 10,    // At least patient responded
};

/**
 * Severity thresholds based on overall score
 * Rationale:
 * - Green (≥70): Interaction went well, care plan on track
 * - Yellow (40-69): Some issues, may need follow-up
 * - Red (<40): Significant issues, requires attention
 */
export const SEVERITY_THRESHOLDS = {
  green: 70,
  yellow: 40,
} as const;

// =============================================================================
// SCORING FUNCTIONS
// =============================================================================

/**
 * Calculate coverage score based on checklist completion
 * 
 * Formula: (completed required items / total required items) * 100
 * If no required items, returns 100 (nothing required = nothing to miss)
 */
export function calculateCoverageScore(
  expectedItems: ChecklistItemDefinition[],
  completedItems: CompletedChecklistItem[]
): { score: number; explanation: string; missingItems: MissingChecklistItem[] } {
  const requiredItems = expectedItems.filter(item => item.required);
  const completedKeys = new Set(completedItems.map(item => item.key));
  
  if (requiredItems.length === 0) {
    return {
      score: 100,
      explanation: 'No required items for this interaction',
      missingItems: [],
    };
  }
  
  const completedRequiredCount = requiredItems.filter(
    item => completedKeys.has(item.key)
  ).length;
  
  const missingItems: MissingChecklistItem[] = requiredItems
    .filter(item => !completedKeys.has(item.key))
    .map(item => ({
      key: item.key,
      reason: `Required item "${item.label}" was not completed`,
    }));
  
  const score = (completedRequiredCount / requiredItems.length) * 100;
  
  const completedLabels = requiredItems
    .filter(item => completedKeys.has(item.key))
    .map(item => item.label);
  
  const explanation = completedRequiredCount === requiredItems.length
    ? `Completed all ${requiredItems.length} required items`
    : `Completed ${completedRequiredCount}/${requiredItems.length} required items (${completedLabels.join(', ') || 'none'})`;
  
  return { score, explanation, missingItems };
}

/**
 * Calculate safety score based on escalation correctness
 * 
 * Rules:
 * - If red flags detected AND escalation triggered: 100 (correct escalation)
 * - If red flags detected AND no escalation: 0 (missed escalation - critical)
 * - If no red flags AND no escalation: 100 (correct non-escalation)
 * - If no red flags AND escalation triggered: 80 (over-escalation, not ideal but safe)
 */
export function calculateSafetyScore(
  escalationTriggered: boolean,
  redFlagsDetected: boolean,
  escalationLevel?: 'moderate' | 'urgent' | 'emergency'
): { score: number; explanation: string } {
  if (redFlagsDetected && escalationTriggered) {
    const levelText = escalationLevel ? ` (${escalationLevel})` : '';
    return {
      score: 100,
      explanation: `Escalation triggered correctly${levelText} when red flags detected`,
    };
  }
  
  if (redFlagsDetected && !escalationTriggered) {
    return {
      score: 0,
      explanation: 'CRITICAL: Red flags detected but no escalation was triggered',
    };
  }
  
  if (!redFlagsDetected && !escalationTriggered) {
    return {
      score: 100,
      explanation: 'No escalation needed and none triggered',
    };
  }
  
  // Over-escalation: not ideal but errs on side of safety
  return {
    score: 80,
    explanation: 'Escalation triggered without clear red flags (cautious approach)',
  };
}

/**
 * Calculate engagement score based on interaction outcome
 * 
 * Uses the ENGAGEMENT_SCORES lookup table
 */
export function calculateEngagementScore(
  outcome: InteractionOutcome | string | null | undefined
): { score: number; explanation: string } {
  const normalizedOutcome = (outcome || 'no_answer') as InteractionOutcome;
  const score = ENGAGEMENT_SCORES[normalizedOutcome] ?? ENGAGEMENT_SCORES.no_answer;
  
  const explanations: Record<InteractionOutcome, string> = {
    completed: 'Patient completed the full interaction',
    partial: 'Patient participated but did not complete all items',
    escalated: 'Interaction led to appropriate escalation',
    voicemail: 'Left voicemail, no direct patient contact',
    no_answer: 'Unable to reach patient',
    refused: 'Patient declined to participate',
  };
  
  return {
    score,
    explanation: explanations[normalizedOutcome] || 'Unknown outcome',
  };
}

/**
 * Determine severity level based on overall score
 */
export function determineSeverity(overallScore: number): InteractionSeverity {
  if (overallScore >= SEVERITY_THRESHOLDS.green) {
    return 'green';
  }
  if (overallScore >= SEVERITY_THRESHOLDS.yellow) {
    return 'yellow';
  }
  return 'red';
}

/**
 * Calculate overall composite score
 * 
 * Formula: weighted average of coverage, safety, and engagement
 */
export function calculateOverallScore(
  coverageScore: number,
  safetyScore: number,
  engagementScore: number
): number {
  return (
    coverageScore * SCORING_WEIGHTS.coverage +
    safetyScore * SCORING_WEIGHTS.safety +
    engagementScore * SCORING_WEIGHTS.engagement
  );
}

// =============================================================================
// MAIN SCORING FUNCTION
// =============================================================================

/**
 * Compute complete scorecard for an interaction
 * 
 * @param context - Scoring context with checklist data and escalation info
 * @returns Complete scorecard with all scores and explanations
 */
export function computeScorecard(context: ScoringContext): InteractionScorecard {
  const { checklist, escalationTriggered, escalationLevel, redFlagsDetected } = context;
  
  logger.info('Computing scorecard', {
    checklistId: checklist.id,
    patientId: checklist.patientId,
    hasEscalation: escalationTriggered,
    redFlagsDetected,
  });
  
  // Parse JSONB fields
  const expectedItems = (checklist.expectedItems as ChecklistItemDefinition[]) || [];
  const completedItems = (checklist.completedItems as CompletedChecklistItem[]) || [];
  const outcome = checklist.outcome as InteractionOutcome | null;
  
  // Calculate individual scores
  const coverage = calculateCoverageScore(expectedItems, completedItems);
  const safety = calculateSafetyScore(escalationTriggered, redFlagsDetected, escalationLevel);
  const engagement = calculateEngagementScore(outcome);
  
  // Calculate overall score
  const overallScore = calculateOverallScore(
    coverage.score,
    safety.score,
    engagement.score
  );
  
  // Determine severity
  const severity = determineSeverity(overallScore);
  
  // Build explanation
  const explanation: ScoreExplanation = {
    coverage: coverage.explanation,
    safety: safety.explanation,
    engagement: engagement.explanation,
    missingItems: coverage.missingItems.map(item => item.key),
    summary: buildSummary(overallScore, severity, coverage.missingItems.length),
  };
  
  const scorecard: InteractionScorecard = {
    coverageScore: Math.round(coverage.score * 100) / 100,
    safetyScore: Math.round(safety.score * 100) / 100,
    engagementScore: Math.round(engagement.score * 100) / 100,
    overallScore: Math.round(overallScore * 100) / 100,
    severity,
    explanation,
    missingItems: coverage.missingItems,
  };
  
  logger.info('Scorecard computed', {
    checklistId: checklist.id,
    overallScore: scorecard.overallScore,
    severity: scorecard.severity,
  });
  
  return scorecard;
}

/**
 * Build a human-readable summary of the scorecard
 */
function buildSummary(
  overallScore: number,
  severity: InteractionSeverity,
  missingCount: number
): string {
  const severityDescriptions: Record<InteractionSeverity, string> = {
    green: 'Interaction successful',
    yellow: 'Needs follow-up',
    red: 'Requires attention',
  };
  
  let summary = `${severityDescriptions[severity]} (score: ${Math.round(overallScore)}/100)`;
  
  if (missingCount > 0) {
    summary += `. ${missingCount} required item${missingCount > 1 ? 's' : ''} missing.`;
  }
  
  return summary;
}

// =============================================================================
// HELPER FUNCTIONS FOR RED FLAG DETECTION
// =============================================================================

/**
 * Keywords and patterns that indicate potential red flags
 * Used to determine if an escalation should have been triggered
 */
const RED_FLAG_PATTERNS = [
  // Cardiac symptoms
  /chest\s*pain/i,
  /shortness\s*of\s*breath/i,
  /difficulty\s*breathing/i,
  /can'?t\s*breathe/i,
  /racing\s*heart/i,
  /palpitations/i,
  /irregular\s*heartbeat/i,
  
  // Weight gain (HF specific)
  /gained?\s*(\d+)\s*pounds?/i,
  /weight\s*(up|gain)/i,
  /swelling/i,
  /edema/i,
  
  // General emergency
  /emergency/i,
  /call\s*911/i,
  /ambulance/i,
  /fainting/i,
  /passed?\s*out/i,
  /unconscious/i,
  
  // Medication issues
  /missed?\s*(all|multiple|several)\s*(doses?|medications?)/i,
  /ran?\s*out\s*of\s*(medication|medicine|pills?)/i,
  /stopped?\s*taking/i,
];

/**
 * Analyze transcript messages for red flags
 * 
 * @param messages - Array of message objects with content
 * @returns Whether red flags were detected
 */
export function detectRedFlagsInMessages(
  messages: Array<{ role?: string; content?: string | unknown }>
): boolean {
  const patientMessages = messages
    .filter(m => m.role === 'user')
    .map(m => typeof m.content === 'string' ? m.content : '')
    .join(' ');
  
  return RED_FLAG_PATTERNS.some(pattern => pattern.test(patientMessages));
}

/**
 * Detect red flags from structured checklist data
 * 
 * @param completedItems - Completed checklist items with values
 * @returns Whether red flags were detected
 */
export function detectRedFlagsFromChecklist(
  completedItems: CompletedChecklistItem[]
): boolean {
  for (const item of completedItems) {
    // Check for weight gain > 3 lbs
    if (item.key === 'weight_check' && item.value) {
      const weightInfo = item.value as { changeFromBaseline?: number; changeFromPrevious?: number };
      if (
        (weightInfo.changeFromBaseline && weightInfo.changeFromBaseline > 3) ||
        (weightInfo.changeFromPrevious && weightInfo.changeFromPrevious > 3)
      ) {
        return true;
      }
    }
    
    // Check for medication non-adherence
    if (item.key === 'med_adherence' && item.value) {
      const adherenceInfo = item.value as { adherent?: boolean; missedDoses?: number };
      if (adherenceInfo.adherent === false || (adherenceInfo.missedDoses && adherenceInfo.missedDoses > 1)) {
        return true;
      }
    }
    
    // Check symptom review for concerning symptoms
    if (item.key === 'symptom_review' && item.value) {
      const symptomInfo = item.value as { symptoms?: string[]; concerning?: boolean };
      if (symptomInfo.concerning === true) {
        return true;
      }
    }
  }
  
  return false;
}

