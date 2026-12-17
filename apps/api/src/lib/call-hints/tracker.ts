/**
 * Live call hints, the tracker (FEATURE_LIVE_CALL_HINTS, off by default).
 *
 * One tracker per call, attached to the call's LLMStreamRouter next to the
 * call-task tracker. It listens to patient turns, Heather's turns, finished
 * tools and identity events, keeps the call's hints in memory, and pushes the
 * whole (small) view as `call_hints:update` on the dashboard socket.
 *
 * Same rules as the call-task tracker:
 *
 *   1. IT CAN NEVER COST A CALL. Handlers are synchronous and wrapped in
 *      try/catch. The gist model call and the publish are fire-and-forget;
 *      nothing Heather waits on is touched or delayed.
 *   2. FLAG FIRST. With the flag off `attachCallHintTracker` returns before
 *      subscribing to anything.
 *   3. NOTHING STORED. State lives in `liveCallHints` for the call, then drops
 *      out shortly after it ends. The post-call summary is the record.
 *
 * The in-memory registry means the page must be served by the same API
 * process as the call, the same constraint the dashboard socket already has.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isFeatureEnabled } from '../feature-flags';
import {
  buildGistInput,
  GIST_SYSTEM_PROMPT,
  hintForToolComplete,
  parseGist,
  upsertHint,
  type CallGist,
  type CallHint,
  type CallHintChannel,
  type GistTurn,
  type LiveCallHintsView,
} from './model';

const logger = createLogger('call-hints');

/** Turns kept for the gist prompt. */
const TURN_WINDOW = 10;
/** An ended call's hints stay readable this long, then drop out. */
const ENDED_RETENTION_MS = 2 * 60 * 1000;
/** A call with no router activity for this long no longer reads as live. */
export const IDLE_NOT_LIVE_MS = 5 * 60 * 1000;

type Emitter = { emit: (event: string, payload: unknown) => void };
let dashboardEmitter: Emitter | null = null;

/** Called once from server.ts with the dashboard WebSocket's event emitter. */
export function setCallHintEmitter(emitter: Emitter | null): void {
  dashboardEmitter = emitter;
}

export interface CallHintsUpdateEvent extends LiveCallHintsView {
  organizationId: string | null;
}

export interface CallHintTrackerDeps {
  publish: (event: CallHintsUpdateEvent) => void;
  resolveOrganizationId: (patientId: string) => Promise<string | null>;
  /** Returns the model's raw text, or null when the model is unavailable. */
  summarize: ((input: string) => Promise<string | null>) | null;
  promptName: (promptType: string) => string | null;
  gistEveryPatientTurns: number;
  now: () => Date;
}

/** patientId -> the tracker for that patient's current (or just-ended) call. */
const liveCallHints = new Map<string, CallHintTracker>();
/** sessionId -> tracker, so the call's cleanup can end it by id. */
const trackersBySession = new Map<string, CallHintTracker>();

/** The current view for a patient, or null when no call is tracked. */
export function getLiveCallHints(patientId: string, now: Date = new Date()): LiveCallHintsView | null {
  const tracker = liveCallHints.get(patientId);
  return tracker ? tracker.view(now) : null;
}

/**
 * Called from the call's cleanup (socket closed). A no-op when the flag is off
 * or the call had no tracker.
 */
export function endCallHintsForSession(sessionId: string): void {
  const tracker = trackersBySession.get(sessionId);
  if (!tracker) return;
  trackersBySession.delete(sessionId);
  tracker.end();
}

/** Tests only. */
export function resetLiveCallHintsForTests(): void {
  liveCallHints.clear();
  trackersBySession.clear();
}

let cachedPromptNames: Map<string, string> | null = null;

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

let gistClient: { chat: (o: any) => Promise<{ message: { content: string | null } }> } | null | undefined;

async function defaultSummarize(input: string): Promise<string | null> {
  if (gistClient === undefined) {
    if (!process.env.OPENAI_API_KEY) {
      gistClient = null;
    } else {
      const { OpenAIClient } = await import('../../../../../packages/models/src/openai-client');
      const { resolveLlmModel } = await import('../../../../../packages/models/src/model-roles');
      // OPENAI_CALL_HINTS_MODEL still wins; no OPENAI_MODEL fallback (LLM cost plan 2.1).
      gistClient = new OpenAIClient(process.env.OPENAI_API_KEY, resolveLlmModel('call_hints_gist').model);
    }
  }
  if (!gistClient) return null;
  const { resolveLlmModel } = await import('../../../../../packages/models/src/model-roles');
  const response = await gistClient.chat({
    feature: 'call_hints_gist',
    messages: [
      { role: 'system', content: GIST_SYSTEM_PROMPT },
      { role: 'user', content: input },
    ],
    maxTokens: 400,
    reasoningEffort: resolveLlmModel('call_hints_gist').reasoningEffort,
    response_format: { type: 'json_object' },
  });
  return response.message.content;
}

function gistEnabled(): boolean {
  return process.env.CALL_HINTS_GIST !== 'false';
}

function gistEvery(): number {
  const n = parseInt(process.env.CALL_HINTS_GIST_EVERY_TURNS || '2', 10);
  return Number.isFinite(n) && n > 0 ? n : 2;
}

function defaultDeps(): CallHintTrackerDeps {
  return {
    publish: (event) => dashboardEmitter?.emit('call_hints:update', event),
    resolveOrganizationId: defaultResolveOrganizationId,
    summarize: gistEnabled() ? defaultSummarize : null,
    promptName: defaultPromptName,
    gistEveryPatientTurns: gistEvery(),
    now: () => new Date(),
  };
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

interface RouterPayload {
  sessionId?: string;
  transcript?: string;
  fullText?: string;
  functionName?: string;
  arguments?: unknown;
  result?: unknown;
  patientId?: string | null;
  reason?: string;
  nameOnly?: boolean;
}

export class CallHintTracker {
  private patientId: string | null;
  private readonly startedAt: Date;
  private updatedAt: Date;
  private endedAt: Date | null = null;
  private identityVerified = false;
  private hints: CallHint[] = [];
  private gist: CallGist | null = null;
  private turns: GistTurn[] = [];
  private patientTurnsSinceGist = 0;
  private gistInFlight = false;
  private gistQueued = false;
  private orgPromise: Promise<string | null> | null = null;

  constructor(
    private readonly ctx: { sessionId: string; channel: CallHintChannel; patientId?: string | null },
    private readonly deps: CallHintTrackerDeps = defaultDeps()
  ) {
    this.patientId = nonEmpty(ctx.patientId);
    this.startedAt = deps.now();
    this.updatedAt = this.startedAt;
    if (this.patientId) liveCallHints.set(this.patientId, this);
  }

  view(now: Date = this.deps.now()): LiveCallHintsView | null {
    if (!this.patientId) return null;
    const live = !this.endedAt && now.getTime() - this.updatedAt.getTime() < IDLE_NOT_LIVE_MS;
    return {
      patientId: this.patientId,
      sessionId: this.ctx.sessionId,
      channel: this.ctx.channel,
      startedAt: this.startedAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      live,
      identityVerified: this.identityVerified,
      gist: this.gist,
      hints: [...this.hints],
    };
  }

  onUserTurn(payload: RouterPayload): void {
    this.safely('user_turn', () => {
      const text = nonEmpty(payload?.transcript);
      if (!text || this.endedAt) return;
      this.pushTurn({ role: 'patient', text });
      this.patientTurnsSinceGist += 1;
      this.touch();
    });
  }

  onAssistantTurn(payload: RouterPayload): void {
    this.safely('assistant_turn', () => {
      const text = nonEmpty(payload?.fullText);
      if (!text || this.endedAt) return;
      this.pushTurn({ role: 'heather', text });
      this.touch();
      if (this.patientTurnsSinceGist >= this.deps.gistEveryPatientTurns) this.requestGist();
    });
  }

  onToolComplete(payload: RouterPayload): void {
    this.safely('tool_complete', () => {
      this.learnPatient(payload?.patientId);
      const hint = hintForToolComplete(
        payload?.functionName,
        payload?.arguments,
        payload?.result,
        this.deps.now().toISOString(),
        this.deps.promptName
      );
      if (!hint) return;
      this.hints = upsertHint(this.hints, hint);
      this.touch();
      this.publish();
    });
  }

  onIdentityVerified(): void {
    this.safely('identity_verified', () => {
      this.identityVerified = true;
      this.hints = upsertHint(this.hints, {
        key: 'identity',
        kind: 'identity',
        text: 'Identity confirmed',
        at: this.deps.now().toISOString(),
      });
      this.touch();
      this.publish();
    });
  }

  onIdentityFailed(): void {
    this.safely('identity_failed', () => {
      if (this.identityVerified) return;
      this.hints = upsertHint(this.hints, {
        key: 'identity',
        kind: 'identity',
        text: 'Identity not confirmed yet',
        at: this.deps.now().toISOString(),
      });
      this.touch();
      this.publish();
    });
  }

  onConversationEnded(): void {
    this.safely('conversation_ended', () => {
      if (this.endedAt) return;
      this.hints = upsertHint(this.hints, {
        key: 'status:wrap',
        kind: 'status',
        text: 'Heather is wrapping up the call',
        at: this.deps.now().toISOString(),
      });
      this.touch();
      this.publish();
    });
  }

  /** The call is over (socket closed). Idempotent. */
  end(): void {
    this.safely('end', () => {
      if (this.endedAt) return;
      this.endedAt = this.deps.now();
      this.touch();
      this.publish();
      const patientId = this.patientId;
      if (!patientId) return;
      const timer = setTimeout(() => {
        if (liveCallHints.get(patientId) === this) liveCallHints.delete(patientId);
      }, ENDED_RETENTION_MS);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  private learnPatient(value: unknown): void {
    const id = nonEmpty(value);
    if (!id || this.patientId) return;
    this.patientId = id;
    liveCallHints.set(id, this);
  }

  private pushTurn(turn: GistTurn): void {
    this.turns.push(turn);
    if (this.turns.length > TURN_WINDOW) this.turns.splice(0, this.turns.length - TURN_WINDOW);
  }

  private touch(): void {
    this.updatedAt = this.deps.now();
  }

  /** Single flight: a request while one runs queues exactly one more. */
  private requestGist(): void {
    if (!this.deps.summarize || !this.patientId) return;
    if (this.gistInFlight) {
      this.gistQueued = true;
      return;
    }
    this.gistInFlight = true;
    this.patientTurnsSinceGist = 0;
    const input = buildGistInput({
      turns: [...this.turns],
      previous: this.gist,
      identityVerified: this.identityVerified,
      hints: this.hints,
    });
    void this.deps
      .summarize(input)
      .then((raw) => {
        if (this.endedAt) return;
        const gist = parseGist(raw, this.deps.now().toISOString());
        if (!gist) return;
        this.gist = gist;
        this.publish();
      })
      .catch((error) => {
        logger.warn('Live call gist skipped (non-blocking)', {
          sessionId: this.ctx.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.gistInFlight = false;
        if (this.gistQueued && !this.endedAt) {
          this.gistQueued = false;
          this.requestGist();
        }
      });
  }

  private organization(): Promise<string | null> {
    if (!this.orgPromise && this.patientId) {
      this.orgPromise = this.deps.resolveOrganizationId(this.patientId).catch(() => null);
    }
    return this.orgPromise ?? Promise.resolve(null);
  }

  private publish(): void {
    const view = this.view();
    if (!view) return;
    void this.organization()
      .then((organizationId) => {
        // Org isolation: the dashboard socket only delivers to clients in this org.
        this.deps.publish({ ...view, organizationId });
      })
      .catch(() => undefined);
  }

  private safely(what: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      logger.warn('Live call hint update skipped (non-blocking)', {
        sessionId: this.ctx.sessionId,
        event: what,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

type RouterLike = { on: (event: string, handler: (payload: RouterPayload) => void) => unknown };

/**
 * Wire a tracker to one call's router. Flag first: with the flag off nothing
 * subscribes. Returns the tracker (or null) so the call can `end()` it.
 */
export function attachCallHintTracker(
  router: RouterLike,
  ctx: { sessionId: string; channel: CallHintChannel; patientId?: string | null },
  deps?: CallHintTrackerDeps
): CallHintTracker | null {
  try {
    if (!isFeatureEnabled('FEATURE_LIVE_CALL_HINTS')) return null;
    const tracker = new CallHintTracker(ctx, deps ?? defaultDeps());
    trackersBySession.set(ctx.sessionId, tracker);
    router.on('user_turn_started', (payload) => tracker.onUserTurn(payload));
    router.on('response_complete', (payload) => tracker.onAssistantTurn(payload));
    router.on('function_call_complete', (payload) => tracker.onToolComplete(payload));
    router.on('identity_verified', () => tracker.onIdentityVerified());
    router.on('identity_failed', () => tracker.onIdentityFailed());
    router.on('conversation_ended', () => tracker.onConversationEnded());
    return tracker;
  } catch (error) {
    logger.warn('Live call hint tracker not attached (non-blocking)', {
      sessionId: ctx.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
