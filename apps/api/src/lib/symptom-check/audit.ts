/**
 * The conversation safety audit's symptom check rows (sibling 5.4): a decided
 * check is the clinical table's decision, not an underescalation. Flag first:
 * null with FEATURE_SYMPTOM_CHECK off (no I/O), so the audit prompt is exactly
 * today's. Fixed fields only, never the patient's words. Never throws.
 */
import type { ConversationAuditRun } from '../../../../../packages/storage/src/schema';
import type { SymptomCheckAuditRow } from '../../../../../packages/triage/src/conversation-safety-audit';
import type { SymptomCheckRow } from '../../../../../packages/triage/src/symptom-check/store';
import type { SymptomCheckPorts } from '../../../../../packages/triage/src/symptom-check/runner';
import { isFeatureEnabled } from '../feature-flags';

export function auditRowsFor(
  rows: readonly SymptomCheckRow[],
  run: Pick<ConversationAuditRun, 'transcriptId' | 'sessionId'>
): SymptomCheckAuditRow[] {
  return rows
    .filter((r) => (run.transcriptId && r.transcriptId === run.transcriptId) || (run.sessionId && r.conversationKey === run.sessionId))
    .map((r) => ({
      family: r.family,
      status: r.status,
      decision: r.decision ?? null,
      rule: r.rule ?? null,
      questionsAsked: r.questionsAsked ?? 0,
      escalationId: r.escalationId ?? null,
      observationId: r.observationId ?? null,
      decidedAt: r.decidedAt ? new Date(r.decidedAt).toISOString() : null,
    }));
}

export async function resolveSymptomChecksForAuditRun(
  run: ConversationAuditRun,
  deps: { ports?: SymptomCheckPorts } = {}
): Promise<SymptomCheckAuditRow[] | null> {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK') || !run.patientId) return null;
  try {
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    const rows = auditRowsFor(await ports.checks.listSymptomChecksForPatient(run.patientId, 25), run);
    return rows.length ? rows : null;
  } catch {
    return null;
  }
}
