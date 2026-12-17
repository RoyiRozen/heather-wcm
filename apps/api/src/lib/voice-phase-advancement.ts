import type { VoiceConversationPhase } from './voice-phase-config';
import {
  getAdaptiveNextStage,
  getStageAdvancementReason,
  type StageAdvancementContext,
} from './voice-stage-context';
import { isChecklistStageAdvancementTool } from './voice-checklist-tools';

export { isChecklistStageAdvancementTool };

export type ChecklistStageAdvancement = {
  previousPhase: VoiceConversationPhase;
  nextPhase: VoiceConversationPhase;
  reason: string;
  stageContext: StageAdvancementContext;
};

/**
 * Evaluate whether checklist progress allows advancing to the next voice phase.
 * Returns undefined when no transition applies (including when escalation freezes advancement).
 */
export function computeChecklistStageAdvancement(
  currentPhase: VoiceConversationPhase,
  stageContext: StageAdvancementContext
): ChecklistStageAdvancement | undefined {
  const nextPhase = getAdaptiveNextStage(currentPhase, stageContext);
  if (!nextPhase) {
    return undefined;
  }

  return {
    previousPhase: currentPhase,
    nextPhase,
    reason: getStageAdvancementReason(currentPhase, stageContext, nextPhase) ?? 'phase_advance',
    stageContext,
  };
}
