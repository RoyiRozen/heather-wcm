/**
 * The symptom check's hooks into the running server, flag first.
 *
 *   - runSymptomCheckSweep: the every-minute pass (cron route
 *     /api/cron/protocol-executor and the ENABLE_BACKGROUND_SCHEDULER interval
 *     in server.ts). No new cron. With FEATURE_SYMPTOM_CHECK off it drains
 *     (R2 P1-15, the rollback): while rows are still owed a page or an
 *     unresolved text, the escalation passes keep running (no heartbeat). One
 *     existence read per process finds nothing to drain and the hook goes
 *     quiet for good (nothing creates rows with the flag off).
 *   - endSymptomChecksForConversation: call end (realtime.ts and web-client.ts
 *     cleanupSession), fire-and-forget; C24 for checks still asking, including
 *     the text checks the call asked (R2 P1-13).
 *
 * Neither ever throws.
 */
import { isFeatureEnabled } from '../feature-flags';
import type { SymptomCheckPorts } from '../../../../../packages/triage/src/symptom-check/runner';
import type { SweepResult } from '../../../../../packages/triage/src/symptom-check/sweep';

const OFF: SweepResult = { skipped: 'flag_off', heartbeat: false, unanswered: 0, unfinished: 0, staleLive: 0, escalated: 0, errors: 0 };

/** Set once a flag-off pass finds nothing owed (per process). */
let drained = false;

/** Test seam. */
export function resetSymptomCheckDrainForTests(): void {
  drained = false;
}

export async function runSymptomCheckSweep(deps: { ports?: SymptomCheckPorts } = {}): Promise<SweepResult> {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) {
    if (drained) return { ...OFF };
    try {
      const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
      if (!(await ports.checks.hasDrainableSymptomChecks())) {
        drained = true;
        return { ...OFF };
      }
      const { sweepSymptomChecks } = await import('../../../../../packages/triage/src/symptom-check/sweep');
      return { ...(await sweepSymptomChecks(ports, { drain: true })), skipped: 'flag_off' };
    } catch {
      return { ...OFF, errors: 1 };
    }
  }
  drained = false;
  try {
    const { sweepSymptomChecks } = await import('../../../../../packages/triage/src/symptom-check/sweep');
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    return await sweepSymptomChecks(ports);
  } catch {
    return { heartbeat: false, unanswered: 0, unfinished: 0, staleLive: 0, escalated: 0, errors: 1 };
  }
}

export async function endSymptomChecksForConversation(
  conversationKey: string,
  deps: { ports?: SymptomCheckPorts; checkIds?: readonly string[] } = {}
): Promise<{ resolved: number; errors: number; skipped?: 'flag_off' }> {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return { resolved: 0, errors: 0, skipped: 'flag_off' };
  try {
    const { endConversationChecks } = await import('../../../../../packages/triage/src/symptom-check/sweep');
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    return await endConversationChecks(ports, conversationKey, { checkIds: deps.checkIds });
  } catch {
    return { resolved: 0, errors: 1 };
  }
}
