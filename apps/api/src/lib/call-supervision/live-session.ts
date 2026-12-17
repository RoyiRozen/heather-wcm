/**
 * Live call supervision: the session that rides on ONE live third-party bridge
 * (apps/api/src/ws/coordinator-call.ts) when the call is supervised.
 *
 * The bridge stays the only dialer and the only audio path. This session:
 *   - authenticates the stream (signed token bound to the supervised call) and
 *     records truthful status (stream start, media heartbeat, close reason);
 *   - turns realtime transcript events into hub turns (speaker labels,
 *     stable item ids, partial then final, barge-in marked "interrupted");
 *   - offers exactly one extra tool, ask_care_manager, strictly validated, and
 *     validates report_call_outcome / end_call strictly too; unknown tools and
 *     malformed arguments do nothing;
 *   - holds the question's deadline with a local timer (fast path) while the
 *     row's deadline in Postgres stays the authority (the sweep recovers after
 *     a restart), polls the row so an answer saved by another process arrives,
 *     and speaks the answer or the fixed fallback only at a quiet moment;
 *   - freezes on a care-team End Call: no further tool actions.
 * Every handler is synchronous or fire-and-forget and never throws into the
 * bridge. Logs carry ids and codes only.
 */
import type { CallSupervisionHub } from './hub';
import { verifySupervisedStreamToken } from './stream-token';
import { finalizeCallAndOpenHandoff, routeQuestionToOwner, type SupervisionRoutingPort } from '../../../../../packages/triage/src/call-supervision/handoff';
import {
  ASK_CARE_MANAGER_TOOL,
  END_CALL_TOOL,
  REPORT_OUTCOME_TOOL,
  buildAnswerNotice,
  buildAskCareManagerTool,
  buildFallbackNotice,
  buildQuestionInstructions,
  parseAskCareManagerArgs,
  parseEndCallArgs,
  parseReportedOutcome,
  questionDefinition,
  relaySentence,
  safeToolNameForLog,
  type RealtimeFunctionTool,
} from '../../../../../packages/triage/src/call-supervision/questions';
import {
  MEDIA_TOUCH_INTERVAL_MS,
  QUESTION_POLL_MS,
  SPEAK_GRACE_MS,
  isHeartbeatFresh,
  questionWaitSeconds,
} from '../../../../../packages/triage/src/call-supervision/settings';
import {
  askQuestion,
  cancelQuestion,
  claimQuestionDelivery,
  expireQuestion,
  recordAudit,
  recordHeatherEndCall,
  recordMediaTouch,
  recordQuestionRelay,
  recordReportedOutcome,
  recordStreamEnded,
  recordStreamStarted,
  recordUnavailableQuestion,
} from '../../../../../packages/triage/src/call-supervision/state';
import type { CallSupervisionCallRow, CallSupervisionQuestionRow, CallSupervisionStore } from '../../../../../packages/triage/src/call-supervision/store';
import { EXPECTED_MEDIA_END_REASONS, isTerminalLifecycle } from '../../../../../packages/triage/src/call-supervision/types';
import type { QuestionCancelReason, SupervisedWorkflowDefinition } from '../../../../../packages/triage/src/call-supervision/types';
import { supervisedWorkflowByKey, workflowForWorkItem } from '../../../../../packages/triage/src/call-supervision/workflow';

/** What the bridge lets the session do. */
export interface BridgeControls {
  /** Send one event to the realtime model socket. */
  sendToModel(payload: Record<string, unknown>): void;
  /** Stop audio Twilio is still playing (barge-in style). */
  clearPlayback(): void;
  /** Ask Twilio to echo a mark once the audio sent so far has played. */
  sendMark(name: string): void;
  /** Close the media link (with a bare <Connect>, Twilio then ends the call). */
  closeMedia(reason: string): void;
}

export interface SupervisionBinding {
  callId: string;
  workItemType: string;
  workItemId: string;
}

export interface LiveSessionDeps {
  store: CallSupervisionStore;
  hub: CallSupervisionHub;
  routing: SupervisionRoutingPort;
  readHeartbeat(): Promise<string | null>;
  isWithinCoverage(now: Date): boolean;
  now(): Date;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Structured log line; ids and codes only. */
  log(event: string, data: Record<string, string | number | boolean | null>): void;
}

export type ToolDecision =
  | { kind: 'reply'; output: string; respond: boolean }
  | { kind: 'report_outcome'; output: string; respond: boolean; outcome: Record<string, unknown> }
  | { kind: 'end_call'; output: string };

export const SUPERVISION_MARK_PREFIX = 'sup-';
const MAX_UNPLAYED_MARKS = 64;
const MAX_TRACKED_TURNS = 256;
const ITEM_ID = /^[A-Za-z0-9_-]{1,100}$/;
const DEADLINE_SLACK_MS = 250;

const sessions = new Map<string, SupervisedBridgeSession>();

/** The live session for a supervised call in THIS process, if any. */
export function getLiveSupervisedSession(callId: string): SupervisedBridgeSession | null {
  return sessions.get(callId) ?? null;
}

export function liveSupervisedSessionCount(): number {
  return sessions.size;
}

function turnKeyFor(itemId: unknown, contentIndex: unknown): string | null {
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return null;
  const index = typeof contentIndex === 'number' && Number.isInteger(contentIndex) && contentIndex >= 0 && contentIndex < 100 ? contentIndex : 0;
  return `${itemId}:${index}`;
}

function json(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function containsSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * Heather's line says the reviewed relay sentence for the chosen option: the
 * whole sentence, words in order (case and punctuation aside), and no other
 * option's sentence in the same line. Options differ by a word or two
 * ("weekday morning" vs "weekday afternoon"), so anything looser would count a
 * different answer as this one. A paraphrase is not counted (reported as not
 * relayed, never the other way round).
 */
export function relayMatches(turnText: string, relay: string, otherRelays: readonly string[] = []): boolean {
  const have = words(turnText);
  if (!containsSequence(have, words(relay))) return false;
  return !otherRelays.some((other) => other !== relay && containsSequence(have, words(other)));
}

export class SupervisedBridgeSession {
  private frozen = false;
  private closed = false;
  private speechActive = false;
  private lastSpeechStoppedAt = Number.NEGATIVE_INFINITY;
  private responseActive = false;
  /** Heather's message turns in the response being generated now. */
  private responseTurnKeys: string[] = [];
  /**
   * Playback marks Twilio has not echoed yet, each with the Heather turns whose
   * audio it closes (empty for a response with no speech, such as a tool call).
   * Only these turns, and the active response's, can be cut off by a barge-in.
   */
  private readonly unplayedMarks = new Map<string, string[]>();
  /** Heather turns Twilio confirmed as played in full (their mark echoed, not interrupted). */
  private readonly playedTurns = new Set<string>();
  /** Heather turns cut off (barge-in or the care team's End Call). */
  private readonly interruptedTurns = new Set<string>();
  /** A line that said the relay sentence, waiting for Twilio to confirm it was played in full. */
  private pendingRelay: { questionId: string; turnKey: string; position: number } | null = null;
  private markSeq = 0;
  private pendingSpeak = false;
  private speakTimer: unknown = null;
  private pendingQuestionId: string | null = null;
  private deadlineTimer: unknown = null;
  private pollTimer: unknown = null;
  private awaitingRelay: { questionId: string; relay: string; otherRelays: string[]; turnsLeft: number } | null = null;
  private lastTouchAt = Number.NEGATIVE_INFINITY;

  private constructor(
    private call: CallSupervisionCallRow,
    private readonly workflow: SupervisedWorkflowDefinition,
    private readonly controls: BridgeControls,
    private readonly deps: LiveSessionDeps
  ) {}

  get callId(): string {
    return this.call.id;
  }

  /**
   * Attach to a starting stream. Null (supervision refused; the bridge must
   * not run the call) unless: the supervised call exists for this work item,
   * its workflow passes the enablement gate, the stream token verifies, and
   * the call has not ended.
   */
  static async attach(
    input: { binding: SupervisionBinding; token: unknown; callSid: string | null; streamSid: string; controls: BridgeControls },
    deps: LiveSessionDeps
  ): Promise<SupervisedBridgeSession | null> {
    const reject = async (code: string, call?: CallSupervisionCallRow | null) => {
      deps.log('call_supervision.stream_rejected', { callId: input.binding.callId, code });
      if (call) {
        await recordAudit(deps.store, {
          kind: 'stream_rejected',
          actorKind: 'telephony',
          callId: call.id,
          organizationId: call.organizationId,
          patientId: call.patientId,
          detail: { code },
          at: deps.now(),
        });
      }
      return null;
    };
    const call = await deps.store.findSupervisedCallById(input.binding.callId).catch(() => null);
    if (!call) return reject('not_found');
    if (call.workItemType !== input.binding.workItemType || call.workItemId !== input.binding.workItemId) return reject('binding_mismatch', call);
    const workflow = supervisedWorkflowByKey(call.workflowKey);
    if (!workflow || workflowForWorkItem(call.workItemType)?.key !== workflow.key) return reject('workflow_not_enabled', call);
    if (!verifySupervisedStreamToken(input.token, { callId: call.id, workItemId: call.workItemId, callSid: input.callSid })) {
      return reject('bad_stream_token', call);
    }
    if (isTerminalLifecycle(call.lifecycle)) return reject('call_ended', call);
    // The care team already asked to end this call (perhaps before it was
    // answered, with a hang-up that failed): no session may run it. Refusing
    // closes the stream, and with a bare <Connect> Twilio then ends the call.
    if (call.endRequestedAt || call.actionsFrozenAt) return reject('end_requested', call);
    const now = deps.now();
    const started = await recordStreamStarted(deps.store, call, { streamSid: input.streamSid, callSid: input.callSid, now });
    if (!started.ok) return reject(`stream_start_${started.code.toLowerCase()}`, call);
    const session = new SupervisedBridgeSession(started.value, workflow, input.controls, deps);
    // Registered at once, so an End Call pressed from here on finds and freezes it.
    sessions.set(call.id, session);
    const [lastCursor, lastPosition] = await Promise.all([
      deps.store.maxSupervisionTurnCursor(call.id).catch(() => 0),
      deps.store.maxSupervisionTurnPosition(call.id).catch(() => 0),
    ]);
    deps.hub.openCall({
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      lastCursor,
      lastPosition,
      workItem: { type: call.workItemType, id: call.workItemId },
      counterpartyKind: call.counterpartyKind,
    });
    await recordAudit(deps.store, {
      kind: 'stream_authenticated',
      actorKind: 'telephony',
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      at: now,
    });
    deps.log('call_supervision.stream_attached', { callId: call.id, workflow: workflow.key, synthetic: call.synthetic });
    // End Call may have committed after the stream start but before the
    // registration above (its process found no session to freeze): honor it now.
    const latest = await deps.store.findSupervisedCallById(call.id).catch(() => null);
    if (latest && (latest.endRequestedAt || latest.actionsFrozenAt)) {
      await session.freeze();
      session.closeMediaForEnd();
    }
    deps.hub.emitChanged(call.id);
    return session;
  }

  /** Extra tools for this call's session.update (only ask_care_manager). */
  extraTools(): RealtimeFunctionTool[] {
    return this.workflow.questions.length > 0 ? [buildAskCareManagerTool(this.workflow)] : [];
  }

  /** Appended to the persona instructions. */
  instructionsSuffix(): string {
    return this.workflow.questions.length > 0 ? buildQuestionInstructions(this.workflow) : '';
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  // ── realtime events (from the model socket) ──

  onRealtimeEvent(msg: Record<string, unknown>): void {
    try {
      this.handleRealtimeEvent(msg);
    } catch {
      // Never break the bridge.
    }
  }

  private handleRealtimeEvent(msg: Record<string, unknown>): void {
    if (this.closed) return;
    const now = this.deps.now();
    const type = typeof msg.type === 'string' ? msg.type : '';
    switch (type) {
      case 'input_audio_buffer.speech_started': {
        this.speechActive = true;
        // Barge-in: only a Heather turn whose audio may still be playing can have
        // been cut off. A turn Twilio confirmed as played is never marked.
        for (const turnKey of this.unplayedHeatherTurns()) this.markTurnInterrupted(turnKey);
        const key = turnKeyFor(msg.item_id, 0);
        if (key) this.deps.hub.observe(this.call.id, { turnKey: key, speaker: 'other_party', at: now });
        break;
      }
      case 'input_audio_buffer.speech_stopped':
        this.speechActive = false;
        this.lastSpeechStoppedAt = now.getTime();
        this.maybeSpeak();
        break;
      case 'input_audio_buffer.committed': {
        const key = turnKeyFor(msg.item_id, 0);
        if (key) this.deps.hub.observe(this.call.id, { turnKey: key, speaker: 'other_party', at: now });
        break;
      }
      case 'conversation.item.input_audio_transcription.delta': {
        const key = turnKeyFor(msg.item_id, msg.content_index);
        if (key && typeof msg.delta === 'string') this.deps.hub.delta(this.call.id, { turnKey: key, speaker: 'other_party', delta: msg.delta, at: now });
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const key = turnKeyFor(msg.item_id, msg.content_index);
        if (key && typeof msg.transcript === 'string') void this.deps.hub.final(this.call.id, { turnKey: key, speaker: 'other_party', text: msg.transcript, at: now });
        break;
      }
      case 'response.created':
        this.responseActive = true;
        this.responseTurnKeys = [];
        // After the care team's End Call Heather says nothing more (the server
        // may still start a response when the other party talks before the
        // hang-up lands).
        if (this.frozen) this.controls.sendToModel({ type: 'response.cancel' });
        // A response the server started (the other party spoke) will read any injected notice.
        if (this.pendingSpeak) this.clearPendingSpeak();
        break;
      case 'response.output_item.added': {
        const item = msg.item as { id?: unknown; type?: unknown } | undefined;
        if (item && item.type === 'message') {
          const key = turnKeyFor(item.id, 0);
          if (key) {
            this.addResponseTurn(key);
            this.deps.hub.observe(this.call.id, { turnKey: key, speaker: 'heather', at: now });
            // After End Call nothing of hers is played (the bridge drops her audio): a line is cut off.
            if (this.frozen) this.markTurnInterrupted(key);
          }
        }
        break;
      }
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta': {
        const key = turnKeyFor(msg.item_id, msg.content_index);
        if (key && typeof msg.delta === 'string') {
          this.addResponseTurn(key);
          this.deps.hub.delta(this.call.id, { turnKey: key, speaker: 'heather', delta: msg.delta, at: now });
          if (this.frozen && !this.interruptedTurns.has(key)) this.markTurnInterrupted(key);
        }
        break;
      }
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done': {
        const key = turnKeyFor(msg.item_id, msg.content_index);
        if (key && typeof msg.transcript === 'string') {
          void this.deps.hub
            .final(this.call.id, { turnKey: key, speaker: 'heather', text: msg.transcript, at: now })
            .then((turn) => this.afterHeatherFinal(turn))
            .catch(() => undefined);
        }
        break;
      }
      case 'response.done': {
        this.responseActive = false;
        this.markSeq += 1;
        const mark = `${SUPERVISION_MARK_PREFIX}${this.markSeq}`;
        this.unplayedMarks.set(mark, this.responseTurnKeys);
        this.responseTurnKeys = [];
        // Bounded: a link that never echoes marks cannot grow this without limit.
        while (this.unplayedMarks.size > MAX_UNPLAYED_MARKS) {
          const oldest = this.unplayedMarks.keys().next().value;
          if (oldest === undefined) break;
          this.unplayedMarks.delete(oldest);
        }
        this.controls.sendMark(mark);
        this.maybeSpeak();
        break;
      }
      default:
        break;
    }
  }

  private addResponseTurn(turnKey: string): void {
    if (!this.responseTurnKeys.includes(turnKey)) this.responseTurnKeys.push(turnKey);
  }

  /** Heather's turns whose audio may still be playing: the active response's, and those behind an unechoed mark. */
  private unplayedHeatherTurns(): string[] {
    const keys = new Set<string>();
    if (this.responseActive) for (const key of this.responseTurnKeys) keys.add(key);
    for (const turnKeys of this.unplayedMarks.values()) for (const key of turnKeys) keys.add(key);
    return [...keys];
  }

  /** A Twilio mark echoed back (audio played or cleared). */
  onTwilioMark(name: unknown): void {
    if (typeof name !== 'string' || !name.startsWith(SUPERVISION_MARK_PREFIX)) return;
    const turnKeys = this.unplayedMarks.get(name) ?? [];
    this.unplayedMarks.delete(name);
    for (const turnKey of turnKeys) {
      if (this.interruptedTurns.has(turnKey)) continue;
      this.playedTurns.add(turnKey);
      if (this.playedTurns.size > MAX_TRACKED_TURNS) this.playedTurns.delete(this.playedTurns.values().next().value as string);
      if (this.pendingRelay && this.pendingRelay.turnKey === turnKey) void this.recordRelay(this.pendingRelay).catch(() => undefined);
    }
    this.maybeSpeak();
  }

  private markTurnInterrupted(turnKey: string): void {
    this.interruptedTurns.add(turnKey);
    if (this.interruptedTurns.size > MAX_TRACKED_TURNS) this.interruptedTurns.delete(this.interruptedTurns.values().next().value as string);
    if (this.pendingRelay && this.pendingRelay.turnKey === turnKey) this.pendingRelay = null; // cut off: not evidence
    this.deps.hub.markInterrupted(this.call.id, turnKey);
  }

  /** Is this the session's frozen state (care-team End Call)? The bridge stops playing Heather's audio. */
  isMuted(): boolean {
    return this.frozen;
  }

  /** Media is flowing (throttled heartbeat). */
  onTwilioMedia(): void {
    if (this.closed) return;
    const now = this.deps.now();
    if (now.getTime() - this.lastTouchAt < MEDIA_TOUCH_INTERVAL_MS) return;
    this.lastTouchAt = now.getTime();
    void recordMediaTouch(this.deps.store, this.call, now)
      .then((result) => {
        // Keep the freshest row either way, so the next write starts from it.
        const fresh = result.ok ? result.value : result.current ?? null;
        if (!fresh) return;
        // A version change counts too: this copy may be stale (it still says
        // in_progress while viewers saw the sweep's "not confirmed").
        const changed = fresh.lifecycle !== this.call.lifecycle || fresh.version !== this.call.version;
        this.call = fresh;
        if (changed) this.deps.hub.emitChanged(this.call.id);
      })
      .catch(() => undefined);
  }

  // ── speaking at a quiet moment ──

  private clearPendingSpeak(): void {
    this.pendingSpeak = false;
    if (this.speakTimer) {
      this.deps.clearTimer(this.speakTimer);
      this.speakTimer = null;
    }
  }

  private maybeSpeak(): void {
    if (!this.pendingSpeak) return;
    if (this.closed || this.frozen) {
      this.clearPendingSpeak();
      return;
    }
    const now = this.deps.now().getTime();
    const quietFor = now - this.lastSpeechStoppedAt;
    const ready = !this.speechActive && !this.responseActive && this.unplayedMarks.size === 0 && quietFor >= SPEAK_GRACE_MS;
    if (ready) {
      this.clearPendingSpeak();
      this.controls.sendToModel({ type: 'response.create' });
      return;
    }
    if (!this.speakTimer) {
      const wait = Math.max(SPEAK_GRACE_MS - Math.max(0, quietFor), 250);
      this.speakTimer = this.deps.setTimer(() => {
        this.speakTimer = null;
        this.maybeSpeak();
      }, wait);
    }
  }

  private injectNotice(text: string): void {
    this.controls.sendToModel({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] },
    });
    this.pendingSpeak = true;
    this.maybeSpeak();
  }

  // ── tools ──

  async onToolCall(name: unknown, argsJson: unknown): Promise<ToolDecision> {
    try {
      return await this.handleToolCall(name, argsJson);
    } catch {
      return { kind: 'reply', output: json({ status: 'error' }), respond: true };
    }
  }

  private async rejectTool(reason: string, toolName: unknown, issues: string[] = []): Promise<ToolDecision> {
    const safeName = safeToolNameForLog(toolName);
    this.deps.log('call_supervision.tool_rejected', { callId: this.call.id, tool: safeName, reason, issues: issues.join(',') });
    await recordAudit(this.deps.store, {
      kind: 'tool_rejected',
      actorKind: 'model',
      callId: this.call.id,
      organizationId: this.call.organizationId,
      patientId: this.call.patientId,
      detail: { tool: safeName, reason, issues: issues.join(',').slice(0, 200) },
      at: this.deps.now(),
    });
    return { kind: 'reply', output: json({ status: 'rejected', reason }), respond: true };
  }

  private async handleToolCall(name: unknown, argsJson: unknown): Promise<ToolDecision> {
    if (this.frozen || this.closed) return { kind: 'reply', output: json({ status: 'refused', reason: 'call_ending' }), respond: false };
    if (name === ASK_CARE_MANAGER_TOOL) return this.handleAsk(argsJson);
    if (name === REPORT_OUTCOME_TOOL) {
      const parsed = parseReportedOutcome(argsJson);
      if (!parsed.ok) return this.rejectTool('invalid_arguments', name, parsed.issues);
      const now = this.deps.now();
      // Evidence points at a transcript line (position), which never changes;
      // a change cursor would move whenever that line is revised.
      const position = this.deps.hub.lastPosition(this.call.id) ?? 0;
      const recorded = await recordReportedOutcome(this.deps.store, this.call, { outcome: parsed.outcome, position, now });
      if (recorded.ok) this.call = recorded.value;
      await recordAudit(this.deps.store, {
        kind: 'outcome_reported',
        actorKind: 'model',
        callId: this.call.id,
        organizationId: this.call.organizationId,
        patientId: this.call.patientId,
        detail: { reached: parsed.outcome.reached, position },
        at: now,
      });
      this.deps.hub.emitChanged(this.call.id);
      return { kind: 'report_outcome', output: 'recorded', respond: true, outcome: parsed.outcome };
    }
    if (name === END_CALL_TOOL) {
      if (!parseEndCallArgs(argsJson).ok) return this.rejectTool('invalid_arguments', name);
      await this.onHeatherEndCall();
      return { kind: 'end_call', output: 'ending' };
    }
    return this.rejectTool('unknown_tool', name);
  }

  private async handleAsk(argsJson: unknown): Promise<ToolDecision> {
    const def = this.workflow;
    const parsed = parseAskCareManagerArgs(argsJson, def);
    if (!parsed.ok) return this.rejectTool('invalid_arguments', ASK_CARE_MANAGER_TOOL, parsed.issues);
    const now = this.deps.now();
    const call = (await this.deps.store.findSupervisedCallById(this.call.id).catch(() => null)) ?? this.call;
    this.call = call;
    if (call.lifecycle !== 'in_progress' || call.actionsFrozenAt) {
      return { kind: 'reply', output: json({ status: 'refused', reason: 'call_not_live' }), respond: true };
    }
    const unavailable = async (reason: QuestionCancelReason): Promise<ToolDecision> => {
      const recorded = await recordUnavailableQuestion(this.deps.store, {
        call,
        workflow: def,
        questionType: parsed.questionType,
        waitSeconds: 0,
        now,
        reason,
      });
      if (recorded.ok) {
        void routeQuestionToOwner({ store: this.deps.store, routing: this.deps.routing }, recorded.value, call, now).catch(() => undefined);
        this.deps.hub.emitChanged(call.id);
      }
      await recordAudit(this.deps.store, {
        kind: 'question_unavailable',
        actorKind: 'system',
        callId: call.id,
        organizationId: call.organizationId,
        patientId: call.patientId,
        refId: recorded.ok ? recorded.value.id : null,
        detail: { reason, questionType: parsed.questionType },
        at: now,
      });
      return { kind: 'reply', output: json({ status: 'unavailable', say: def.lines.fallback, instruction: 'Say the line above once and continue the call. Do not guess.' }), respond: true };
    };
    if (def.coverage.hours === 'coverage_hours' && !this.deps.isWithinCoverage(now)) return unavailable('outside_coverage');
    const heartbeat = await this.deps.readHeartbeat().catch(() => null);
    if (!isHeartbeatFresh(heartbeat, now)) return unavailable('recovery_unavailable');

    const asked = await askQuestion(this.deps.store, {
      call,
      workflow: def,
      questionType: parsed.questionType,
      waitSeconds: questionWaitSeconds(def.wait.defaultWaitSeconds),
      now,
    });
    if (!asked.ok) {
      switch (asked.code) {
        case 'PENDING_EXISTS':
          return { kind: 'reply', output: json({ status: 'already_waiting', say: def.lines.stillChecking }), respond: true };
        case 'ALREADY_ASKED': {
          const prior = asked.current;
          if (prior?.state === 'answered' && prior.answer) {
            const relay = relaySentence(def, prior.questionType, prior.answer.choice);
            if (relay) return { kind: 'reply', output: json({ status: 'answered_before', say: relay }), respond: true };
          }
          return { kind: 'reply', output: json({ status: 'unavailable', say: def.lines.fallback }), respond: true };
        }
        case 'LIMIT_REACHED':
        case 'NO_OWNER':
        case 'STORE_ERROR':
          return { kind: 'reply', output: json({ status: 'unavailable', say: def.lines.fallback }), respond: true };
        default:
          return { kind: 'reply', output: json({ status: 'refused', reason: 'call_not_live' }), respond: true };
      }
    }
    const question = asked.value;
    this.armQuestion(question);
    await recordAudit(this.deps.store, {
      kind: 'question_asked',
      actorKind: 'model',
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      refId: question.id,
      detail: { questionType: question.questionType, sequence: question.sequence },
      at: now,
    });
    this.deps.log('call_supervision.question_asked', { callId: call.id, questionId: question.id, sequence: question.sequence });
    this.deps.hub.emitChanged(call.id);
    const holding = def.wait.policy === 'hold_with_explanation';
    return {
      kind: 'reply',
      output: json({
        status: 'waiting',
        question_id: question.id,
        say: holding ? def.lines.hold : def.lines.fallback,
        instruction: holding
          ? 'Say the line above once, then wait quietly. Do not guess the answer.'
          : 'Say the line above once and continue. If an answer arrives later you will get a system message.',
      }),
      respond: true,
    };
  }

  // ── question lifecycle in the live call ──

  private armQuestion(question: CallSupervisionQuestionRow): void {
    this.stopQuestionTimers();
    this.pendingQuestionId = question.id;
    const delay = Math.max(0, question.deadlineAt.getTime() - this.deps.now().getTime()) + DEADLINE_SLACK_MS;
    this.deadlineTimer = this.deps.setTimer(() => {
      this.deadlineTimer = null;
      void this.onDeadline(question.id);
    }, delay);
    this.schedulePoll(question.id);
  }

  private schedulePoll(questionId: string): void {
    if (this.pollTimer) this.deps.clearTimer(this.pollTimer);
    this.pollTimer = this.deps.setTimer(() => {
      this.pollTimer = null;
      if (this.pendingQuestionId !== questionId || this.closed) return;
      void this.onQuestionChanged(questionId).finally(() => {
        if (this.pendingQuestionId === questionId && !this.closed) this.schedulePoll(questionId);
      });
    }, QUESTION_POLL_MS);
  }

  private stopQuestionTimers(): void {
    if (this.deadlineTimer) this.deps.clearTimer(this.deadlineTimer);
    if (this.pollTimer) this.deps.clearTimer(this.pollTimer);
    this.deadlineTimer = null;
    this.pollTimer = null;
  }

  private async onDeadline(questionId: string): Promise<void> {
    const question = await this.deps.store.findSupervisionQuestionById(questionId).catch(() => null);
    if (!question || question.callId !== this.call.id) return;
    if (question.state === 'pending') {
      const now = this.deps.now();
      const expired = await expireQuestion(this.deps.store, { question, now });
      if (expired.ok && !expired.idempotent) {
        await recordAudit(this.deps.store, {
          kind: 'question_expired',
          actorKind: 'system',
          callId: this.call.id,
          organizationId: this.call.organizationId,
          patientId: this.call.patientId,
          refId: question.id,
          detail: { by: 'bridge' },
          at: now,
        });
      } else if (!expired.ok && expired.code === 'NOT_DUE') {
        // Clock skew with the row's deadline: try again shortly.
        this.deadlineTimer = this.deps.setTimer(() => void this.onDeadline(questionId), DEADLINE_SLACK_MS);
        return;
      }
    }
    await this.onQuestionChanged(questionId);
  }

  /**
   * A question moved (answered on any process, expired, cancelled). Hands the
   * answer or the fallback to the call exactly once (claim), routes an
   * unanswered question to the owner.
   */
  async onQuestionChanged(questionId: string): Promise<void> {
    const question = await this.deps.store.findSupervisionQuestionById(questionId).catch(() => null);
    if (!question || question.callId !== this.call.id || question.state === 'pending') return;
    if (this.pendingQuestionId === question.id) {
      this.pendingQuestionId = null;
      this.stopQuestionTimers();
    }
    const now = this.deps.now();
    if (question.state === 'answered' && !question.deliveredAt) {
      await this.deliver(question, 'answer', now);
    } else if (question.state === 'expired' && !question.deliveredAt) {
      await this.deliver(question, 'fallback', now);
    }
    if (question.state === 'expired' || question.state === 'cancelled') {
      void routeQuestionToOwner({ store: this.deps.store, routing: this.deps.routing }, question, this.call, now).catch(() => undefined);
    }
    this.deps.hub.emitChanged(this.call.id);
  }

  private async deliver(question: CallSupervisionQuestionRow, kind: 'answer' | 'fallback', now: Date): Promise<void> {
    if (this.closed || this.frozen) return; // the call is ending: the answer stays undelivered (unresolved)
    const text =
      kind === 'answer' && question.answer
        ? buildAnswerNotice(this.workflow, question.questionType, question.answer.choice, question.sequence)
        : buildFallbackNotice(this.workflow, question.questionType, question.sequence);
    if (!text) return;
    const claim = await claimQuestionDelivery(this.deps.store, { question, kind, now });
    if (!claim.ok) return;
    // The claim statement refuses a frozen call. If End Call froze this session
    // during the claim's round trip (its database write landed after the claim),
    // the notice still goes in, so the record "given to Heather" stays true, but
    // she is muted and no relay can count.
    this.injectNotice(text);
    if (this.frozen || this.closed) return;
    if (kind === 'answer' && question.answer) {
      const relay = relaySentence(this.workflow, question.questionType, question.answer.choice);
      const otherRelays = (questionDefinition(this.workflow, question.questionType)?.options ?? []).map((o) => o.relay).filter((r) => r !== relay);
      if (relay) this.awaitingRelay = { questionId: question.id, relay, otherRelays, turnsLeft: 2 };
    }
    await recordAudit(this.deps.store, {
      kind: 'question_delivered',
      actorKind: 'system',
      callId: this.call.id,
      organizationId: this.call.organizationId,
      patientId: this.call.patientId,
      refId: question.id,
      detail: { kind },
      at: now,
    });
  }

  /**
   * A saved Heather line that says the relay sentence becomes evidence only
   * once Twilio confirms it was played in full (its mark echoed and it was not
   * cut off); the transcript is generated ahead of the audio.
   */
  private async afterHeatherFinal(turn: { turnKey: string; speaker: string; text: string; cursor: number | null; position: number } | null): Promise<void> {
    const waiting = this.awaitingRelay;
    // Only a saved line can be evidence (an unsaved one is not in the transcript).
    if (!waiting || !turn || turn.speaker !== 'heather' || turn.cursor === null) return;
    if (relayMatches(turn.text, waiting.relay, waiting.otherRelays)) {
      if (this.interruptedTurns.has(turn.turnKey)) return; // cut off before it was heard
      const candidate = { questionId: waiting.questionId, turnKey: turn.turnKey, position: turn.position };
      if (this.playedTurns.has(turn.turnKey)) await this.recordRelay(candidate);
      else this.pendingRelay = candidate;
      return;
    }
    waiting.turnsLeft -= 1;
    if (waiting.turnsLeft <= 0 && !this.pendingRelay) this.awaitingRelay = null;
  }

  private async recordRelay(candidate: { questionId: string; turnKey: string; position: number }): Promise<void> {
    if (this.pendingRelay === candidate) this.pendingRelay = null;
    if (this.awaitingRelay?.questionId === candidate.questionId) this.awaitingRelay = null;
    const question = await this.deps.store.findSupervisionQuestionById(candidate.questionId).catch(() => null);
    if (question) await recordQuestionRelay(this.deps.store, { question, position: candidate.position });
    this.deps.hub.emitChanged(this.call.id);
  }

  private async cancelPending(reason: QuestionCancelReason): Promise<void> {
    const questions = await this.deps.store.listSupervisionQuestionsForCall(this.call.id).catch(() => [] as CallSupervisionQuestionRow[]);
    const now = this.deps.now();
    for (const question of questions) {
      if (question.state !== 'pending') continue;
      const cancelled = await cancelQuestion(this.deps.store, { question, reason, now });
      if (cancelled.ok && !cancelled.idempotent) {
        await recordAudit(this.deps.store, {
          kind: 'question_cancelled',
          actorKind: 'system',
          callId: this.call.id,
          organizationId: this.call.organizationId,
          patientId: this.call.patientId,
          refId: question.id,
          detail: { reason },
          at: now,
        });
        void routeQuestionToOwner({ store: this.deps.store, routing: this.deps.routing }, cancelled.value, this.call, now).catch(() => undefined);
      }
    }
    this.pendingQuestionId = null;
    this.stopQuestionTimers();
  }

  // ── ending ──

  /** Care-team End Call: stop every further action at once (the hang-up is done by the caller). */
  async freeze(): Promise<void> {
    if (this.frozen) return;
    this.frozen = true;
    this.clearPendingSpeak();
    // Relay tracking stays: a line Twilio already confirmed as played still
    // counts when its save lands; lines not heard are marked interrupted below
    // (and every line after this is, as it is first seen).
    // Whatever Heather had not finished playing is cut off by the hang-up.
    for (const turnKey of this.unplayedHeatherTurns()) this.markTurnInterrupted(turnKey);
    try {
      if (this.responseActive) this.controls.sendToModel({ type: 'response.cancel' });
      this.controls.clearPlayback();
    } catch {
      // Best effort: the hang-up follows regardless.
    }
    await this.cancelPending('call_ending');
    this.deps.hub.emitChanged(this.call.id);
  }

  /** Close the media link on purpose (care-team End Call fallback when the REST hang-up failed). */
  closeMediaForEnd(): void {
    this.controls.closeMedia('care_team_end');
  }

  async onHeatherEndCall(): Promise<void> {
    const now = this.deps.now();
    const result = await recordHeatherEndCall(this.deps.store, this.call, now);
    if (result.ok) this.call = result.value;
    await this.cancelPending('call_ended');
    this.deps.hub.emitChanged(this.call.id);
  }

  /** The bridge closed (any reason). Never claims the call ended; telephony confirms that. */
  async onBridgeClosed(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearPendingSpeak();
    this.stopQuestionTimers();
    sessions.delete(this.call.id);
    const now = this.deps.now();
    const fresh = (await this.deps.store.findSupervisedCallById(this.call.id).catch(() => null)) ?? this.call;
    const ended = await recordStreamEnded(this.deps.store, fresh, { reason, now });
    if (ended.ok) this.call = ended.value;
    // A close we did not ask for means the link was lost, not that the call ended.
    const expected = (EXPECTED_MEDIA_END_REASONS as readonly string[]).includes(reason);
    await this.cancelPending(expected ? 'call_ended' : 'link_lost');
    // Telephony may have confirmed the end while our link was still open (the
    // status waits for the link close, so a drop is recorded as one): finalize now.
    if (isTerminalLifecycle(this.call.lifecycle) && !this.call.observedOutcome) {
      await finalizeCallAndOpenHandoff({ store: this.deps.store, routing: this.deps.routing }, this.call, now).catch(() => undefined);
    }
    this.deps.hub.closeCall(this.call.id);
    this.deps.log('call_supervision.stream_closed', { callId: this.call.id, reason: reason.slice(0, 32) });
    this.deps.hub.emitChanged(this.call.id);
  }
}

/** Test seam: forget every live session (the module keeps them per process). */
export function resetLiveSupervisedSessions(): void {
  sessions.clear();
}
