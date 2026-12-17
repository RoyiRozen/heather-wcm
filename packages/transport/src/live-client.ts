/**
 * `GptLiveClient` — a hand-written WebSocket client for OpenAI's GPT-Live-1 API
 * (`/v1/live/sessions`).
 *
 * Deliberately NOT built on the `openai` SDK: the installed 4.104.0 predates the
 * Live resource, and bumping it would touch `audio.transcriptions.create`,
 * `audio.speech.create` and `chat.completions.create` across the repo. A raw
 * `ws` client is also the established pattern here (`realtime-client.ts`,
 * `voice-lab/ws.ts`, `ws/clinic-call.ts`). The SDK bump is its own change later.
 *
 * Shape differences from `OpenAIRealtimeClient` that drive this design:
 *  - The session is configured ONCE. There is no mid-call `session.update` for
 *    instructions/voice/format — only the delegation sub-config can change.
 *  - There is no `response.create` for the VOICE model and no `response.cancel`.
 *    The model decides when to speak and when to stop; we never drive turns.
 *  - Every steering action is an APPEND, is cumulative, and cannot be retracted.
 *  - Acks correlate by `client_event_id` echoing the `event_id` we sent, so every
 *    mutating call is promise-shaped rather than fire-and-forget.
 *
 * Protocol verified 2026-09-25 against a real session and the `openai@7.23.0`
 * Live types; see `docs/GPT_LIVE_PROTOCOL_NOTES.md` → "Verified findings".
 */

import { EventEmitter } from 'events';
import { appendFileSync } from 'fs';
import WebSocket from 'ws';

import { createLogger } from '../../common/src/logger';
import { getOpenAiApiBaseUrl } from '../../common/src/region-config';
import {
  LIVE_APPEND_MAX_TOKENS,
  estimateLiveTokens,
  readDelegationId,
  type LiveBackendUsage,
  type LiveResponsesDelegationConfig,
  type LiveServerEvent,
  type LiveSessionConfig,
  type LiveSessionStarted,
} from '../../common/src/live-types';

const logger = createLogger('live-client');

/**
 * Hard-fail an append slightly under the documented 500-token ceiling. The
 * estimate is chars/4, which is approximate; the margin keeps a borderline
 * append from being silently dropped mid-call.
 */
const APPEND_TOKEN_HARD_LIMIT = 480;

const START_TIMEOUT_MS = 10_000;
const ACK_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 8_000;

export interface GptLiveClientOptions {
  apiKey: string;
  /** `OpenAI-Safety-Identifier`: a hash of the patient id, never the id itself. */
  safetyIdentifier?: string;
  /** Override the endpoint (tests point this at an in-process server). */
  url?: string;
  /** Write every inbound event to this JSONL path, for capturing fixtures. */
  recordTo?: string;
  /** Correlates this client's logs with the call. */
  sessionId?: string;
}

export interface LiveFunctionCall {
  delegationId?: string;
  callId: string;
  name: string;
  argumentsJson: string;
}

export interface LiveSessionClosedResult {
  reason?: string;
  seconds?: number;
}

/** Resolve the Live endpoint from the same base URL the Realtime client uses. */
export function getOpenAiLiveWebSocketUrl(): string {
  const host = new URL(getOpenAiApiBaseUrl()).host;
  return `wss://${host}/v1/live/sessions`;
}

interface PendingAck {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** Server event types that satisfy this ack. */
  expect: string[];
}

/**
 * Emits:
 *   started              (LiveSessionStarted)
 *   audio                (base64 string, session output format)
 *   input_transcript     ({ delta, startMs, endMs })
 *   output_transcript    ({ delta, startMs, endMs })
 *   delegation_created   ({ delegationId, target, offsetMs })
 *   backend_event        ({ delegationId, event })
 *   function_call        (LiveFunctionCall)
 *   backend_completed    ({ delegationId, usage })
 *   usage                ({ seconds, contextRatio })
 *   error                (Error-shaped payload from the server)
 *   closed               (LiveSessionClosedResult)
 *   socket_closed        ({ code, reason })
 */
export class GptLiveClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private readonly options: GptLiveClientOptions;
  private eventCounter = 0;
  private readonly pendingAcks = new Map<string, PendingAck>();
  private closeResolve: ((result: LiveSessionClosedResult) => void) | null = null;
  private closeTimer: NodeJS.Timeout | null = null;
  private closedResult: LiveSessionClosedResult | null = null;
  /** Latest snapshot from `session.usage.updated` — snapshots, NOT increments. */
  private lastUsageSeconds = 0;

  constructor(options: GptLiveClientOptions) {
    super();
    this.options = options;
  }

  /** Seconds billed for this session, from the last snapshot or the close event. */
  getUsageSeconds(): number {
    return this.closedResult?.seconds ?? this.lastUsageSeconds;
  }

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private nextEventId(prefix: string): string {
    this.eventCounter += 1;
    return `${prefix}_${this.eventCounter}`;
  }

  /** Open the socket and configure the session. Resolves on `session.started`. */
  async start(config: LiveSessionConfig): Promise<LiveSessionStarted> {
    const url = this.options.url || getOpenAiLiveWebSocketUrl();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.apiKey}`,
    };
    if (this.options.safetyIdentifier) {
      headers['OpenAI-Safety-Identifier'] = this.options.safetyIdentifier;
    }

    logger.info('Connecting to GPT-Live', {
      sessionId: this.options.sessionId,
      callflowEvent: 'live.session.connecting',
      urlHost: new URL(url).host,
      model: config.model,
      voice: config.audio?.output?.voice,
      inputFormat: config.audio?.format?.type,
      backendModel: config.delegation?.responses?.model,
      toolCount: config.delegation?.responses?.tools?.length ?? 0,
    });

    return new Promise<LiveSessionStarted>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, { headers });
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`GPT-Live session.start timed out after ${START_TIMEOUT_MS}ms`));
        try {
          ws.close();
        } catch {
          /* already closing */
        }
      }, START_TIMEOUT_MS);

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };

      ws.on('open', () => {
        this.sendRaw({ type: 'session.start', event_id: this.nextEventId('start'), session: config });
      });

      ws.on('message', (raw: WebSocket.Data) => {
        let event: LiveServerEvent;
        try {
          event = JSON.parse(raw.toString()) as LiveServerEvent;
        } catch (error) {
          logger.warn('Unparseable GPT-Live frame', {
            sessionId: this.options.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }

        this.record(event);

        // The handshake owns the first `session.started` / pre-start `error`.
        if (!settled) {
          if (event.type === 'session.started') {
            settled = true;
            clearTimeout(timer);
            logger.info('GPT-Live session started', {
              sessionId: this.options.sessionId,
              callflowEvent: 'live.session.started',
              liveSessionId: (event as LiveSessionStarted).session?.id,
            });
            this.emit('started', event);
            resolve(event as LiveSessionStarted);
            return;
          }
          if (event.type === 'error') {
            const err = event.error ?? {};
            fail(new Error(`${err.code ?? err.type ?? 'error'}: ${err.message ?? 'unknown'}`));
            return;
          }
        }

        this.handleEvent(event);
      });

      ws.on('error', (error: Error) => {
        logger.error('GPT-Live socket error', error, { sessionId: this.options.sessionId });
        this.emitErrorSafely(error);
        fail(error);
      });

      ws.on('close', (code: number, reasonBuffer: Buffer) => {
        const reason = reasonBuffer?.length ? reasonBuffer.toString() : undefined;
        // A socket that dies before `session.closed` is a transport failure the
        // caller must be able to distinguish from an orderly close.
        this.rejectAllPending(new Error(`socket closed (${code})`));
        if (this.closeResolve) {
          const resolveClose = this.closeResolve;
          this.closeResolve = null;
          if (this.closeTimer) clearTimeout(this.closeTimer);
          resolveClose(this.closedResult ?? { reason: reason ?? `socket_close_${code}` });
        }
        this.emit('socket_closed', { code, reason });
        fail(new Error(`socket closed before session.started (${code})`));
      });
    });
  }

  private record(event: LiveServerEvent): void {
    if (!this.options.recordTo) return;
    try {
      appendFileSync(this.options.recordTo, `${JSON.stringify(event)}\n`);
    } catch {
      /* fixture capture is best-effort; never break a call for it */
    }
  }

  private handleEvent(event: LiveServerEvent): void {
    switch (event.type) {
      case 'session.output_audio.delta':
        this.emit('audio', event.delta);
        return;

      case 'session.input_transcript.delta':
        this.emit('input_transcript', {
          delta: event.delta,
          startMs: event.start_ms,
          endMs: event.end_ms,
        });
        return;

      case 'session.output_transcript.delta':
        this.emit('output_transcript', {
          delta: event.delta,
          startMs: event.start_ms,
          endMs: event.end_ms,
        });
        return;

      case 'session.delegation.created': {
        const delegationId = readDelegationId(event);
        logger.debug('Delegation created', {
          sessionId: this.options.sessionId,
          callflowEvent: 'live.delegation.created',
          delegationId,
          offsetMs: event.offset_ms,
        });
        this.emit('delegation_created', {
          delegationId,
          target: event.delegation?.target ?? event.target,
          offsetMs: event.offset_ms,
        });
        return;
      }

      case 'response.event': {
        const delegationId = readDelegationId(event);
        const inner = event.event;
        this.emit('backend_event', { delegationId, event: inner });

        // Unwrap the two inner events callers actually act on.
        if (inner?.type === 'response.output_item.done' && inner.item?.type === 'function_call') {
          const item = inner.item;
          if (item.call_id && item.name) {
            this.emit('function_call', {
              delegationId,
              callId: item.call_id,
              name: item.name,
              argumentsJson: item.arguments ?? '{}',
            } satisfies LiveFunctionCall);
          }
          return;
        }
        if (inner?.type === 'response.completed') {
          this.emit('backend_completed', {
            delegationId,
            usage: inner.response?.usage as LiveBackendUsage | undefined,
          });
        }
        return;
      }

      case 'session.usage.updated':
        if (typeof event.usage?.seconds === 'number') {
          this.lastUsageSeconds = event.usage.seconds;
        }
        this.emit('usage', {
          seconds: event.usage?.seconds,
          contextRatio: event.context_window?.usage_ratio,
        });
        return;

      case 'session.updated':
      case 'session.instructions.appended':
      case 'session.thinking.appended':
      case 'session.commentary.appended':
      case 'session.input_audio.muted':
      case 'session.input_audio.unmuted':
        this.resolveAck(event.type, event.client_event_id ?? event.event_id);
        return;

      case 'session.closed': {
        this.closedResult = { reason: event.reason, seconds: event.usage?.seconds };
        if (typeof event.usage?.seconds === 'number') this.lastUsageSeconds = event.usage.seconds;
        logger.info('GPT-Live session closed', {
          sessionId: this.options.sessionId,
          callflowEvent: 'live.session.closed',
          reason: event.reason,
          seconds: event.usage?.seconds,
        });
        this.emit('closed', this.closedResult);
        if (this.closeResolve) {
          const resolveClose = this.closeResolve;
          this.closeResolve = null;
          if (this.closeTimer) clearTimeout(this.closeTimer);
          resolveClose(this.closedResult);
        }
        return;
      }

      case 'info':
        logger.info('GPT-Live info', {
          sessionId: this.options.sessionId,
          callflowEvent: 'live.info',
          code: event.code,
          message: event.message,
        });
        return;

      case 'error': {
        const err = event.error ?? {};
        logger.error('GPT-Live error event', new Error(err.message ?? 'unknown'), {
          sessionId: this.options.sessionId,
          callflowEvent: 'live.error',
          code: err.code,
          errorType: err.type,
          param: err.param,
          clientEventId: err.client_event_id,
        });
        // An error naming one of our events settles that promise rather than
        // leaving the caller hanging until its timeout.
        if (err.client_event_id) {
          const pending = this.pendingAcks.get(err.client_event_id);
          if (pending) {
            this.pendingAcks.delete(err.client_event_id);
            clearTimeout(pending.timer);
            pending.reject(new Error(`${err.code ?? err.type ?? 'error'}: ${err.message ?? ''}`));
          }
        }
        this.emitErrorSafely(err);
        return;
      }

      default:
        return;
    }
  }

  /**
   * Emit an error WITHOUT the EventEmitter footgun.
   *
   * `EventEmitter` throws `ERR_UNHANDLED_ERROR` when `'error'` is emitted with
   * no listener attached. On a voice call that is not a nuisance — an `error`
   * frame from OpenAI arriving in a window where the server has not yet
   * attached (or has already detached) its handler would throw out of a
   * WebSocket 'message' callback and take down the whole Node process, killing
   * every concurrent patient call on that instance rather than just this one.
   *
   * So: always emit on `live_error`, which has no special semantics, and emit
   * the conventional `'error'` only when somebody is actually listening.
   */
  private emitErrorSafely(payload: unknown): void {
    this.emit('live_error', payload);
    if (this.listenerCount('error') > 0) {
      this.emit('error', payload);
    }
  }

  private resolveAck(eventType: string, clientEventId?: string): void {
    if (!clientEventId) return;
    const pending = this.pendingAcks.get(clientEventId);
    if (!pending) return;
    if (pending.expect.length > 0 && !pending.expect.includes(eventType)) return;
    this.pendingAcks.delete(clientEventId);
    clearTimeout(pending.timer);
    pending.resolve();
  }

  private rejectAllPending(error: Error): void {
    for (const [, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingAcks.clear();
  }

  private sendRaw(event: Record<string, unknown>): void {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('GPT-Live socket is not open');
    }
    this.ws.send(JSON.stringify(event));
  }

  /** Send a frame and wait for its ack, correlated by `client_event_id`. */
  private sendAwaitingAck(
    event: Record<string, unknown>,
    eventId: string,
    expect: string[]
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(eventId);
        reject(new Error(`GPT-Live ack timeout for ${String(event.type)} (${eventId})`));
      }, ACK_TIMEOUT_MS);
      this.pendingAcks.set(eventId, { resolve, reject, timer, expect });
      try {
        this.sendRaw(event);
      } catch (error) {
        this.pendingAcks.delete(eventId);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Forward one base64 audio frame. Fire-and-forget: there is no ack. */
  sendAudio(base64Audio: string): void {
    if (!base64Audio) return;
    this.sendRaw({ type: 'session.input_audio.append', audio: base64Audio });
  }

  private appendChannel(
    type:
      | 'session.instructions.append'
      | 'session.thinking.append'
      | 'session.commentary.append',
    ackType: string,
    content: string,
    options: { delegationId?: string | null } = {}
  ): Promise<void> {
    // `delegation_id` is required on every append; null = general session
    // context, which is the only value Responses delegation accepts.
    const delegationId = options.delegationId ?? null;
    const tokens = estimateLiveTokens(content);
    if (tokens > APPEND_TOKEN_HARD_LIMIT) {
      // Fail locally rather than let the server drop it: an append that never
      // lands is a silent behavior change mid-call.
      return Promise.reject(
        new Error(
          `append is ~${tokens} tokens, over the ${APPEND_TOKEN_HARD_LIMIT} limit ` +
            `(documented ceiling ${LIVE_APPEND_MAX_TOKENS})`
        )
      );
    }
    const eventId = this.nextEventId('append');
    logger.info('GPT-Live append', {
      sessionId: this.options.sessionId,
      callflowEvent: 'live.append.sent',
      channel: type,
      tokens,
      eventId,
    });
    return this.sendAwaitingAck(
      {
        type,
        event_id: eventId,
        delegation_id: delegationId,
        content,
      },
      eventId,
      [ackType]
    ).then(() => {
      logger.debug('GPT-Live append acked', {
        sessionId: this.options.sessionId,
        callflowEvent: 'live.append.acked',
        channel: type,
        tokens,
        eventId,
      });
    });
  }

  /** Change how the voice model behaves. Cumulative and NOT retractable. */
  appendInstructions(content: string, options?: { delegationId?: string | null }): Promise<void> {
    return this.appendChannel(
      'session.instructions.append',
      'session.instructions.appended',
      content,
      options
    );
  }

  /** Give the voice model silent facts, without telling it how to behave. */
  appendThinking(content: string, options?: { delegationId?: string | null }): Promise<void> {
    return this.appendChannel(
      'session.thinking.append',
      'session.thinking.appended',
      content,
      options
    );
  }

  /** Speakable context: something the voice model should communicate to the caller. */
  appendCommentary(content: string, options?: { delegationId?: string | null }): Promise<void> {
    return this.appendChannel(
      'session.commentary.append',
      'session.commentary.appended',
      content,
      options
    );
  }

  /**
   * Update the delegated backend — the ONLY mutable part of a live session.
   * This is how identity verification swaps the gate prompt for the verified
   * one, and how an active escalation bumps reasoning effort.
   */
  updateDelegation(responses: Partial<LiveResponsesDelegationConfig>): Promise<void> {
    const eventId = this.nextEventId('update');
    return this.sendAwaitingAck(
      {
        type: 'session.update',
        event_id: eventId,
        // `delegation.type` is required on every update, even though it cannot change.
        session: { delegation: { type: 'responses', responses } },
      },
      eventId,
      ['session.updated']
    );
  }

  mute(): Promise<void> {
    const eventId = this.nextEventId('mute');
    return this.sendAwaitingAck({ type: 'session.input_audio.mute', event_id: eventId }, eventId, [
      'session.input_audio.muted',
    ]);
  }

  unmute(): Promise<void> {
    const eventId = this.nextEventId('unmute');
    return this.sendAwaitingAck({ type: 'session.input_audio.unmute', event_id: eventId }, eventId, [
      'session.input_audio.unmuted',
    ]);
  }

  /** Hand one tool result back to the backend. No ack; `continueBackend` follows. */
  submitFunctionResult(callId: string, outputJson: string): void {
    this.sendRaw({
      type: 'response.item.create',
      event_id: this.nextEventId('item'),
      item: { type: 'function_call_output', call_id: callId, output: outputJson },
    });
  }

  /**
   * Push a typed user message into the BACKEND conversation (not the voice
   * model). Used by the deterministic safety net when a rule fires and the voice
   * model did not delegate on its own; `continueBackend` must follow.
   */
  submitBackendUserMessage(text: string): void {
    this.sendRaw({
      type: 'response.item.create',
      event_id: this.nextEventId('item'),
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
  }

  /** Resume the backend after the LAST pending result of a delegation. */
  continueBackend(): void {
    this.sendRaw({ type: 'response.create', event_id: this.nextEventId('continue') });
  }

  /**
   * Close the session and wait for `session.closed`. Resolves (never rejects)
   * so the end-of-call path cannot hang: on timeout it force-closes and reports
   * `reason: 'timeout'`. Billing runs per second until the session is closed.
   */
  close(): Promise<LiveSessionClosedResult> {
    if (this.closedResult) return Promise.resolve(this.closedResult);
    if (!this.isOpen()) return Promise.resolve({ reason: 'socket_not_open' });

    return new Promise<LiveSessionClosedResult>((resolve) => {
      this.closeResolve = resolve;
      this.closeTimer = setTimeout(() => {
        logger.warn('GPT-Live close timed out; forcing socket close', {
          sessionId: this.options.sessionId,
          timeoutMs: CLOSE_TIMEOUT_MS,
        });
        this.closeResolve = null;
        try {
          this.ws?.close();
        } catch {
          /* already closing */
        }
        resolve({ reason: 'timeout', seconds: this.lastUsageSeconds });
      }, CLOSE_TIMEOUT_MS);

      try {
        this.sendRaw({ type: 'session.close', event_id: this.nextEventId('close') });
      } catch (error) {
        if (this.closeTimer) clearTimeout(this.closeTimer);
        this.closeResolve = null;
        resolve({
          reason: error instanceof Error ? error.message : 'send_failed',
          seconds: this.lastUsageSeconds,
        });
      }
    });
  }

  /** Drop the socket without an orderly close (teardown / reconnect). */
  destroy(): void {
    this.rejectAllPending(new Error('client destroyed'));
    if (this.closeTimer) clearTimeout(this.closeTimer);
    try {
      this.ws?.close();
    } catch {
      /* already closing */
    }
    this.ws = null;
  }
}
