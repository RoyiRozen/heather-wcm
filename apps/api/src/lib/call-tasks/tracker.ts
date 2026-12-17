/**
 * Live task checklist, the tracker (FEATURE_CALL_TASK_CHECKLIST, off by default).
 *
 * One tracker per call. It listens to the call's LLMStreamRouter, which is the
 * single place every voice tool call passes through (the Realtime engine and
 * the TTS pipeline both route there), and turns each action tool into a
 * checklist row: yellow when Heather starts it, then green, yellow or red from
 * the tool's own result (see model.ts for the rules).
 *
 * Three rules:
 *
 *   1. IT CAN NEVER COST A CALL. Every handler is synchronous, wrapped in
 *      try/catch, and hands persistence and the dashboard publish off as
 *      fire-and-forget promises that swallow their own errors. The tool result
 *      Heather is waiting for is never touched or delayed.
 *   2. FLAG FIRST. With the flag off, `attachCallTaskTracker` returns before
 *      subscribing to anything: no listener, no row, no event.
 *   3. ONE WRITER. This is the only module that writes `call_tasks`, through
 *      `upsertSnapshot`, which only accepts a higher version.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isFeatureEnabled } from '../feature-flags';
import {
  callTaskSpecFor,
  completeAttempt,
  detailFor,
  failAttempt,
  interpretToolResult,
  startAttempt,
  taskKeyFor,
  toViewItem,
  type AttemptInput,
  type CallTaskState,
  type CallTaskViewItem,
  type DetailOptions,
} from './model';

const logger = createLogger('call-tasks');

export type CallTaskChannel = 'voice' | 'web';

/** The payload the router emits for `function_call_started|complete|error`. */
export interface RouterToolEvent {
  sessionId?: string;
  callId?: string;
  functionName?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  patientId?: string | null;
  transcriptId?: string | null;
  timestamp?: number;
}

export interface CallTaskUpdateEvent {
  patientId: string;
  organizationId: string | null;
  sessionId: string;
  transcriptId: string | null;
  channel: CallTaskChannel;
  task: CallTaskViewItem;
}

type Emitter = { emit: (event: string, payload: unknown) => void };

let dashboardEmitter: Emitter | null = null;

/** Called once from server.ts with the dashboard WebSocket's event emitter. */
export function setCallTaskEmitter(emitter: Emitter | null): void {
  dashboardEmitter = emitter;
}

export interface CallTaskTrackerDeps {
  persist: (row: {
    patientId: string;
    transcriptId: string | null;
    sessionId: string;
    channel: CallTaskChannel;
    task: CallTaskState;
  }) => Promise<void>;
  publish: (event: CallTaskUpdateEvent) => void;
  resolveOrganizationId: (patientId: string) => Promise<string | null>;
  detailOptions: DetailOptions;
  now: () => Date;
}

async function defaultPersist(row: Parameters<CallTaskTrackerDeps['persist']>[0]): Promise<void> {
  const { callTaskRepository } = await import(
    '../../../../../packages/storage/src/repositories/call-task-repository'
  );
  const t = row.task;
  await callTaskRepository.upsertSnapshot({
    patientId: row.patientId,
    transcriptId: row.transcriptId,
    sessionId: row.sessionId,
    channel: row.channel,
    taskKey: t.taskKey,
    toolName: t.toolName,
    label: t.label,
    detail: t.detail,
    status: t.status,
    reason: t.reason,
    level: t.level,
    attempts: t.attempts,
    failures: t.failures,
    refType: t.refType,
    refId: t.refId,
    version: t.version,
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
    updatedAt: t.updatedAt,
  });
}

async function defaultResolveOrganizationId(patientId: string): Promise<string | null> {
  try {
    const { patientRepository } = await import(
      '../../../../../packages/storage/src/repositories/patient-repository'
    );
    const patient = await patientRepository.findById(patientId);
    return patient?.organizationId ?? null;
  } catch {
    return null;
  }
}

let cachedPromptNames: Map<string, string> | null = null;

/** Escalation prompt id -> display name, read once from the prompt catalog. */
function defaultPromptName(promptType: string): string | null {
  try {
    if (!cachedPromptNames) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { escalationPrompts } = require('../../../../../packages/triage/src/escalation-prompts') as {
        escalationPrompts: Array<{ id: string; name?: string }>;
      };
      cachedPromptNames = new Map(escalationPrompts.map((p) => [p.id, p.name ?? p.id]));
    }
    return cachedPromptNames.get(promptType) ?? null;
  } catch {
    return null;
  }
}

export const defaultDetailOptions: DetailOptions = { promptName: defaultPromptName };

function defaultDeps(): CallTaskTrackerDeps {
  return {
    persist: defaultPersist,
    publish: (event) => dashboardEmitter?.emit('call_task:update', event),
    resolveOrganizationId: defaultResolveOrganizationId,
    detailOptions: defaultDetailOptions,
    now: () => new Date(),
  };
}

function parseArgs(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Unparseable arguments: the row falls back to the tool's base key.
    }
  }
  return {};
}

/**
 * The per-call state. Exported for tests; production code uses
 * `attachCallTaskTracker`.
 */
export class CallTaskTracker {
  private readonly tasks = new Map<string, CallTaskState>();
  private readonly orgByPatient = new Map<string, Promise<string | null>>();
  /** callId -> row key, so a completion lands on the row its start opened. */
  private readonly keyByCallId = new Map<string, string>();

  constructor(
    private readonly ctx: { sessionId: string; channel: CallTaskChannel },
    private readonly deps: CallTaskTrackerDeps = defaultDeps()
  ) {}

  /** Current rows, oldest first (tests and debugging). */
  snapshot(): CallTaskState[] {
    return [...this.tasks.values()].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }

  onStarted(event: RouterToolEvent): void {
    this.handle(event, (prev, input) => startAttempt(prev, input));
  }

  onComplete(event: RouterToolEvent): void {
    const args = parseArgs(event.arguments);
    this.handle(event, (prev, input) =>
      completeAttempt(prev, { ...input, outcome: interpretToolResult(String(event.functionName), args, event.result) })
    );
  }

  onError(event: RouterToolEvent): void {
    this.handle(event, (prev, input) => failAttempt(prev, input));
  }

  private handle(
    event: RouterToolEvent,
    step: (prev: CallTaskState | undefined, input: AttemptInput) => CallTaskState
  ): void {
    try {
      const spec = callTaskSpecFor(event.functionName);
      if (!spec) return;
      const patientId = typeof event.patientId === 'string' && event.patientId ? event.patientId : null;
      if (!patientId) return; // No patient page to show it on.

      const args = parseArgs(event.arguments);
      const callId = typeof event.callId === 'string' ? event.callId : '';
      const taskKey = (callId && this.keyByCallId.get(callId)) || taskKeyFor(spec, args);
      if (callId) this.keyByCallId.set(callId, taskKey);

      const input: AttemptInput = {
        taskKey,
        toolName: String(event.functionName),
        label: spec.label,
        detail: detailFor(spec, args, this.deps.detailOptions),
        at: this.deps.now(),
      };
      const next = step(this.tasks.get(taskKey), input);
      this.tasks.set(taskKey, next);
      this.emit(patientId, typeof event.transcriptId === 'string' ? event.transcriptId : null, next);
    } catch (error) {
      logger.warn('Call task update skipped (non-blocking)', {
        sessionId: this.ctx.sessionId,
        functionName: event.functionName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private organizationFor(patientId: string): Promise<string | null> {
    let pending = this.orgByPatient.get(patientId);
    if (!pending) {
      pending = this.deps.resolveOrganizationId(patientId).catch(() => null);
      this.orgByPatient.set(patientId, pending);
    }
    return pending;
  }

  private emit(patientId: string, transcriptId: string | null, task: CallTaskState): void {
    const { sessionId, channel } = this.ctx;
    const snapshot = { ...task };

    void this.deps
      .persist({ patientId, transcriptId, sessionId, channel, task: snapshot })
      .catch((error) => {
        logger.warn('Failed to save a call task (non-blocking)', {
          sessionId,
          taskKey: snapshot.taskKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });

    void this.organizationFor(patientId)
      .then((organizationId) => {
        // Org isolation: the dashboard socket only delivers to clients in this org.
        this.deps.publish({
          patientId,
          organizationId,
          sessionId,
          transcriptId,
          channel,
          task: toViewItem(sessionId, snapshot),
        });
      })
      .catch(() => undefined);
  }
}

type RouterLike = { on: (event: string, handler: (payload: RouterToolEvent) => void) => unknown };

/**
 * Wire a tracker to one call's router. Flag first: with the flag off nothing
 * subscribes. Returns the tracker (or null) so callers and tests can inspect it.
 */
export function attachCallTaskTracker(
  router: RouterLike,
  ctx: { sessionId: string; channel: CallTaskChannel },
  deps?: CallTaskTrackerDeps
): CallTaskTracker | null {
  try {
    if (!isFeatureEnabled('FEATURE_CALL_TASK_CHECKLIST')) return null;
    const tracker = new CallTaskTracker(ctx, deps ?? defaultDeps());
    router.on('function_call_started', (payload) => tracker.onStarted(payload));
    router.on('function_call_complete', (payload) => tracker.onComplete(payload));
    router.on('function_call_error', (payload) => tracker.onError(payload));
    return tracker;
  } catch (error) {
    logger.warn('Call task tracker not attached (non-blocking)', {
      sessionId: ctx.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
