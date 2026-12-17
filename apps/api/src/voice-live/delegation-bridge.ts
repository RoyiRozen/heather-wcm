/**
 * The delegation bridge (Wave 3.2).
 *
 * GPT-Live's backend asks for a tool; this runs it through the SAME dispatch
 * the Realtime engine uses (`llmRouter.onFunctionCall`) and hands the result
 * back. Every clinical side effect — weight logging, escalation creation and
 * paging, appointment booking — therefore behaves identically on both engines,
 * because it is literally the same code path.
 *
 * Two things this owns that the Realtime engine gets for free:
 *
 *  1. **`reportedTranscript`.** Tool handlers ground their work in what the
 *     patient actually said (the live-evidence gate refuses to escalate on
 *     something absent from this call). Realtime correlates by response id;
 *     here the ledger resolves it from the delegation's offset, so a tool acts
 *     on a stable, closed turn rather than a half-arrived one.
 *  2. **Parallel-call accounting.** A delegation may request several tools at
 *     once. The backend must be resumed exactly ONCE, after the last result —
 *     resuming early makes it answer without the other tools' outputs.
 */

import { EventEmitter } from 'events';

import { createLogger } from '../../../../packages/common/src/logger';
import type { TranscriptLedger } from './transcript-ledger';
import {
  TOOL_TIMEOUT_SENTINEL,
  getToolCallTimeoutMs,
  runToolWithTimeout,
  shapeThrownResult,
  shapeTimeoutResult,
} from './tool-timeout';

const logger = createLogger('voice-live-delegation');

/** The subset of the live client this bridge drives. */
export interface DelegationClient {
  submitFunctionResult(callId: string, outputJson: string): void;
  continueBackend(): void;
}

/** The subset of the router this bridge calls. */
export interface DelegationRouter {
  onFunctionCall(
    callId: string,
    functionName: string,
    argumentsJson: string,
    context?: { reportedTranscript?: string }
  ): Promise<unknown>;
}

export interface DelegationBridgeOptions {
  client: DelegationClient;
  llmRouter: DelegationRouter;
  ledger: Pick<TranscriptLedger, 'reportedTranscriptFor' | 'addToolCall' | 'completeToolCall'>;
  sessionId: string;
  patientId?: string;
  transcriptId?: string;
  destinationLabel?: string;
  toolTimeoutMs?: number;
  /** A longer (or shorter) wait for one tool on this call; undefined = the default. */
  toolTimeoutMsFor?: (toolName: string) => number | undefined;
  /** A tool-specific answer when the tool runs out of time (undefined = the generic timeout result). */
  timeoutResultFor?: (toolName: string) => unknown | undefined;
  /** True for tools whose arguments must never reach a log line. */
  neverLogArguments?: (toolName: string) => boolean;
  /**
   * Awaited after the last result of a delegation and BEFORE the backend is
   * resumed. The live engine uses it for the identity gate: a successful
   * `verify_patient_identity` swaps the backend to the verified prompt, and
   * that `session.update` must land before the backend answers — otherwise it
   * answers a verified caller under the gate prompt. Never throws onward.
   */
  beforeContinue?: () => Promise<void>;
}

export interface IncomingFunctionCall {
  delegationId?: string;
  callId: string;
  name: string;
  argumentsJson: string;
}

/**
 * Emits:
 *   tool_completed ({ name, callId, delegationId, result })
 */
export class DelegationBridge extends EventEmitter {
  private readonly options: DelegationBridgeOptions;
  /** Outstanding call ids per delegation, so the backend resumes exactly once. */
  private readonly pendingByDelegation = new Map<string, Set<string>>();
  /** Delegation offsets, for resolving the reported transcript. */
  private readonly offsetByDelegation = new Map<string, number>();

  constructor(options: DelegationBridgeOptions) {
    super();
    this.options = options;
  }

  /** Record a delegation's offset so tool calls can resolve their transcript. */
  onDelegationCreated(delegationId: string | undefined, offsetMs?: number): void {
    if (!delegationId || typeof offsetMs !== 'number') return;
    this.offsetByDelegation.set(delegationId, offsetMs);
  }

  /** Run one requested tool end to end. */
  async handleFunctionCall(call: IncomingFunctionCall): Promise<void> {
    const { client, llmRouter, ledger, sessionId } = this.options;
    const timeoutMs =
      this.options.toolTimeoutMsFor?.(call.name) ?? this.options.toolTimeoutMs ?? getToolCallTimeoutMs();
    const delegationKey = call.delegationId ?? '__no_delegation__';

    const pending = this.pendingByDelegation.get(delegationKey) ?? new Set<string>();
    pending.add(call.callId);
    this.pendingByDelegation.set(delegationKey, pending);

    const offsetMs = call.delegationId
      ? this.offsetByDelegation.get(call.delegationId)
      : undefined;
    const reportedTranscript = ledger.reportedTranscriptFor(offsetMs);
    const startedAt = Date.now();

    ledger.addToolCall({
      name: call.name,
      callId: call.callId,
      argumentsJson: call.argumentsJson,
      atMs: startedAt,
      delegationId: call.delegationId,
      reportedTranscript,
    });

    // Field names match the Realtime engine's exactly — the eval harness reads
    // these from runtime_logs on both engines and compares them.
    logger.info('🧩 Function call started', {
      callflowEvent: 'voice.tool.started',
      sessionId,
      callId: call.callId,
      name: call.name,
      delegationId: call.delegationId,
    });

    let result: unknown;
    let timedOut = false;
    const toolPromise = Promise.resolve(
      llmRouter.onFunctionCall(call.callId, call.name, call.argumentsJson, { reportedTranscript })
    );

    try {
      const raced = await runToolWithTimeout(toolPromise, timeoutMs);
      if (raced === TOOL_TIMEOUT_SENTINEL) {
        timedOut = true;
        logger.error('Tool call exceeded timeout, returning structured result', undefined, {
          sessionId,
          callId: call.callId,
          functionName: call.name,
          timeoutMs,
          elapsedMs: Date.now() - startedAt,
        });
        result = this.options.timeoutResultFor?.(call.name) ?? shapeTimeoutResult(call.name, {
          sessionId,
          patientId: this.options.patientId,
          transcriptId: this.options.transcriptId,
          destinationLabel: this.options.destinationLabel,
          pendingPromise: toolPromise,
          argumentsJson: call.argumentsJson,
        });
      } else {
        result = raced;
      }
    } catch (error) {
      logger.error('Tool call threw, returning structured error', error, {
        sessionId,
        callId: call.callId,
        functionName: call.name,
        elapsedMs: Date.now() - startedAt,
      });
      result = shapeThrownResult(call.name, { destinationLabel: this.options.destinationLabel });
    }

    ledger.completeToolCall(call.callId, result, { resultAtMs: Date.now(), timedOut });

    logger.info('🔧 Function call', {
      callflowEvent: 'voice.tool.completed',
      sessionId,
      callId: call.callId,
      name: call.name,
      // Some tools' arguments carry the patient's own words or a text to send; never logged.
      ...(this.options.neverLogArguments?.(call.name) ? {} : { arguments: call.argumentsJson }),
      durationMs: Date.now() - startedAt,
      timedOut,
    });

    // The socket can be down mid-tool (a reconnect in flight). The result is
    // then lost with that session, but the bookkeeping below must still run:
    // a leaked pending call holds the end-of-call gate until the watchdog.
    try {
      client.submitFunctionResult(call.callId, safeStringify(result));
    } catch (error) {
      logger.warn('Could not hand a tool result back to the backend', {
        sessionId,
        callId: call.callId,
        name: call.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Resume the backend only once every tool of THIS delegation has answered.
    pending.delete(call.callId);
    if (pending.size === 0) {
      this.pendingByDelegation.delete(delegationKey);
      if (this.options.beforeContinue) {
        try {
          await this.options.beforeContinue();
        } catch (error) {
          logger.warn('beforeContinue failed; resuming the backend anyway', {
            sessionId,
            delegationId: call.delegationId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      try {
        client.continueBackend();
      } catch (error) {
        logger.warn('Could not resume the backend', {
          sessionId,
          delegationId: call.delegationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.emit('tool_completed', {
      name: call.name,
      callId: call.callId,
      delegationId: call.delegationId,
      result,
    });
  }

  /** Log backend token usage for the cost model. */
  onBackendCompleted(delegationId: string | undefined, usage: unknown): void {
    logger.info('Live backend usage', {
      callflowEvent: 'live.backend.usage',
      sessionId: this.options.sessionId,
      delegationId,
      usage,
    });
  }

  /** True while any tool is still running (the end sequence waits on this). */
  hasPendingCalls(): boolean {
    return this.pendingByDelegation.size > 0;
  }
}

/**
 * A tool result must never break the wire. A circular or unserializable result
 * would throw inside the socket callback and take the call down.
 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch (error) {
    logger.warn('Tool result was not serializable; sending a minimal error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return JSON.stringify({ error: 'unserializable_result' });
  }
}
