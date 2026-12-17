/**
 * Tools that update the call checklist and may trigger adaptive phase advancement.
 */

export const CHECKLIST_STAGE_ADVANCEMENT_TOOLS = new Set([
  'mark_checklist_topic',
  'log_daily_weight',
  'log_weight',
  'log_medication_adherence',
]);

export function isChecklistStageAdvancementTool(functionName: string): boolean {
  return CHECKLIST_STAGE_ADVANCEMENT_TOOLS.has(functionName);
}

function isWeightLogToolName(functionName: string): boolean {
  return functionName === 'log_daily_weight' || functionName === 'log_weight';
}

/**
 * When weight logging recommends escalation, defer checklist phase advance until
 * the model finishes its current assistant turn (so create_escalation stays available).
 */
export function shouldDeferChecklistAdvanceForWeightEscalation(
  functionName: string,
  result: unknown
): boolean {
  if (!isWeightLogToolName(functionName)) {
    return false;
  }
  return (
    result != null &&
    typeof result === 'object' &&
    (result as { escalationRecommended?: boolean }).escalationRecommended === true
  );
}
