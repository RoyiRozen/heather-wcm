/**
 * Tool-call timeout and result shaping for the live engine (Wave 3.2 support).
 *
 * A COPY of the behavior in `apps/api/src/ws/realtime.ts` (the
 * `runToolWithTimeout` helper and the sentinel handling around it), not an
 * import: house rule 3 freezes that file, and the helper is a private
 * module-level function there. Copying keeps the rollback path untouched and
 * lets the two engines diverge deliberately rather than by accident.
 *
 * The shaping rules are not cosmetic — each one exists because the honest
 * answer and the true answer diverged on a real call:
 *
 *  - `log_daily_weight` persists in the background and the write almost always
 *    lands after the 6s budget. Telling the patient "there was an error logging
 *    your weight" is usually a lie, so a timed-out weight returns a
 *    non-committal "noted, one moment".
 *  - Escalation tools are the same: the row nearly always lands (the Aug 19
 *    timeouts were the SMS retry ladder sleeping inside the tool budget). A
 *    timeout says the alert is being recorded, and the still-running promise is
 *    replayed once in the background so an alert is never silently lost.
 *  - A tool that actually THROWS on the escalation path is different: nothing
 *    was recorded, so the patient is told plainly to call the care team
 *    themselves today, and 9-1-1 if it worsens. Never "the team has been
 *    notified".
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { retryEscalationToolCallOnce } from '../../../../packages/triage/src/escalation-detector';

const logger = createLogger('voice-live-tool-timeout');

export const TOOL_TIMEOUT_SENTINEL = Symbol('tool_call_timeout');

/** Default 6s, same knob the Realtime engine reads. */
export function getToolCallTimeoutMs(): number {
  const configured = parseInt(process.env.VOICE_TOOL_CALL_TIMEOUT_MS || '6000', 10);
  return Number.isFinite(configured) && configured >= 1000 ? configured : 6000;
}

/**
 * Race a tool against the timeout. A rejection is passed through as a rejection
 * (the caller must be able to tell a thrown tool from a slow one); only the
 * timeout resolves to the sentinel.
 */
export function runToolWithTimeout<T>(
  toolPromise: Promise<T>,
  timeoutMs: number
): Promise<T | typeof TOOL_TIMEOUT_SENTINEL> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(TOOL_TIMEOUT_SENTINEL), timeoutMs);
    toolPromise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        resolve(Promise.reject(error) as unknown as T);
      });
  });
}

const ESCALATION_TOOLS = new Set(['create_escalation', 'triage_escalation']);

export interface ToolTimeoutContext {
  sessionId: string;
  patientId?: string;
  transcriptId?: string;
  /** Escalation destination in patient-facing words, e.g. "your care team". */
  destinationLabel?: string;
  /** The still-running call, replayed once if it ultimately rejects. */
  pendingPromise?: Promise<unknown>;
  argumentsJson?: string;
}

/**
 * What to hand back when a tool exceeds its budget. Never claims success or
 * failure for the two tools whose writes usually land late.
 */
export function shapeTimeoutResult(
  functionName: string,
  context: ToolTimeoutContext
): Record<string, unknown> {
  const destination = context.destinationLabel?.trim() || 'your care team';

  if (functionName === 'log_daily_weight') {
    return {
      status: 'pending',
      tool: functionName,
      note: 'Recording is still finishing in the background. Acknowledge with a brief, non-committal line such as "Let me note that — one moment." Do NOT tell the patient it failed or that there was an error.',
    };
  }

  if (ESCALATION_TOOLS.has(functionName)) {
    // Replay once in the background if the slow call ultimately rejects, so an
    // alert is never lost to a timeout. A second failure is logged for
    // post-call review rather than retried again.
    if (context.pendingPromise) {
      void context.pendingPromise.then(
        () => undefined,
        (lateError) => {
          logger.error('Timed-out escalation tool ultimately failed', lateError, {
            callflowEvent: 'voice.escalation.tool_error',
            sessionId: context.sessionId,
            functionName,
          });
          if (functionName === 'create_escalation' && context.patientId) {
            retryEscalationToolCallOnce({
              patientId: context.patientId,
              transcriptId: context.transcriptId,
              functionArgs: context.argumentsJson ?? '{}',
              aiResponse: 'Live engine escalation (background retry after timeout)',
            });
          }
        }
      );
    }
    return {
      status: 'pending',
      tool: functionName,
      note: `The alert is still being recorded. Say you are flagging it for ${destination} and continue; do not say it failed.`,
    };
  }

  return { error: 'tool_timeout', tool: functionName };
}

/**
 * What to hand back when a tool THREW. For escalations this is the one case
 * where nothing was recorded, so the patient must be told plainly.
 */
export function shapeThrownResult(
  functionName: string,
  context: Pick<ToolTimeoutContext, 'destinationLabel'>
): Record<string, unknown> {
  if (ESCALATION_TOOLS.has(functionName)) {
    const destination = context.destinationLabel?.trim() || 'your care team';
    return {
      status: 'error',
      recorded: false,
      tool: functionName,
      speakToPatient: `Say: "I wasn't able to send that to ${destination} just now, so please call them yourself today about this — and if it gets worse, call nine-one-one." Do not say the team has been notified.`,
    };
  }
  return { error: 'tool_error', tool: functionName };
}
