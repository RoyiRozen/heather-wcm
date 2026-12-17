/**
 * SYNTHETIC demo support: fake communication adapters. They speak the same
 * frames the real bridge parses (Twilio media-stream JSON, OpenAI realtime GA
 * events), so the synthetic call runs through the REAL bridge
 * (ws/coordinator-call.ts), the real live session, hub, one writer and
 * routing. Nothing here opens a network connection, dials, texts or reads
 * production data. Every line Heather or the "other party" says comes from
 * the synthetic script; the call is labelled SYNTHETIC end to end.
 */
import { EventEmitter } from 'events';
import type { SupervisionRoutingPort } from '../../../../../../packages/triage/src/call-supervision/handoff';
import type { TelephonyPort } from '../telephony';
import type { DemoClock } from './clock';

/** How long a fake tool call waits for the bridge's reply (real clock; the virtual clock never waits). */
const TOOL_REPLY_WAIT_MS = 10_000;

export { SYNTHETIC_SID_PREFIX as SYNTHETIC_CALL_SID_PREFIX } from '../telephony-registry';

/** A socket the bridge can use (readyState 1 = open, like ws.WebSocket.OPEN). */
export class FakeSocket extends EventEmitter {
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  onSend: ((payload: Record<string, unknown>) => void) | null = null;

  send(data: string): void {
    if (this.readyState !== 1) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    this.sent.push(payload);
    this.onSend?.(payload);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  /** Simulate a process crash: the socket is gone and NO handler runs (no close event). */
  kill(): void {
    this.readyState = 3;
    this.removeAllListeners();
  }

  /** Deliver one frame to the bridge, as the remote side would. */
  deliver(payload: Record<string, unknown>): void {
    if (this.readyState !== 1) return;
    this.emit('message', Buffer.from(JSON.stringify(payload)));
  }
}

/** The Twilio side of the media stream. Echoes marks after "playback", and at once on clear. */
export class FakeTwilioMedia {
  readonly socket = new FakeSocket();
  private pendingMarks: Array<{ name: string; timer: unknown }> = [];
  streamSid = '';

  constructor(private readonly clock: DemoClock, private readonly playbackMs = 600) {
    this.socket.onSend = (payload) => this.onBridgeSend(payload);
  }

  private onBridgeSend(payload: Record<string, unknown>): void {
    if (payload.event === 'mark') {
      const name = String((payload.mark as { name?: unknown } | undefined)?.name ?? '');
      const entry = { name, timer: null as unknown };
      entry.timer = this.clock.setTimer(() => {
        this.pendingMarks = this.pendingMarks.filter((m) => m !== entry);
        this.socket.deliver({ event: 'mark', streamSid: this.streamSid, mark: { name } });
      }, this.playbackMs);
      this.pendingMarks.push(entry);
    } else if (payload.event === 'clear') {
      // Twilio empties its audio buffer and returns the pending marks.
      const marks = this.pendingMarks;
      this.pendingMarks = [];
      for (const mark of marks) {
        this.clock.clearTimer(mark.timer);
        this.socket.deliver({ event: 'mark', streamSid: this.streamSid, mark: { name: mark.name } });
      }
    }
  }

  start(input: { streamSid: string; callSid: string; requestId: string; supervisionToken: string }): void {
    this.streamSid = input.streamSid;
    this.socket.deliver({
      event: 'start',
      streamSid: input.streamSid,
      start: { streamSid: input.streamSid, callSid: input.callSid, customParameters: { requestId: input.requestId, supervisionToken: input.supervisionToken } },
    });
  }

  media(): void {
    this.socket.deliver({ event: 'media', streamSid: this.streamSid, media: { payload: 'AAAA' } });
  }

  /** Twilio's own stop frame (the call ended or the stream was stopped). */
  stop(): void {
    this.socket.deliver({ event: 'stop', streamSid: this.streamSid });
  }

  /** The media socket breaks with no stop frame (a dropped link). */
  drop(): void {
    this.socket.close();
  }
}

/** The realtime model side. The runner drives it; it records what the bridge sends. */
export class FakeRealtimeModel {
  readonly socket = new FakeSocket();
  private seq = 0;
  sessionUpdates: Array<Record<string, unknown>> = [];
  responseCreates = 0;
  readonly systemNotices: string[] = [];
  private readonly outputs = new Map<string, string>();

  constructor(private readonly clock: DemoClock) {
    this.socket.onSend = (payload) => this.onBridgeSend(payload);
  }

  /** The bridge asked for the model socket: open it once its listeners are registered. */
  connect(): FakeSocket {
    this.clock.setTimer(() => this.socket.emit('open'), 0);
    return this.socket;
  }

  private onBridgeSend(payload: Record<string, unknown>): void {
    switch (payload.type) {
      case 'session.update':
        this.sessionUpdates.push(payload);
        this.socket.deliver({ type: 'session.updated' });
        break;
      case 'response.create':
        this.responseCreates += 1;
        break;
      case 'conversation.item.create': {
        const item = payload.item as { type?: string; role?: string; call_id?: string; output?: string; content?: Array<{ text?: string }> } | undefined;
        if (item?.type === 'function_call_output' && item.call_id) this.outputs.set(item.call_id, String(item.output ?? ''));
        if (item?.type === 'message' && item.role === 'system') this.systemNotices.push(String(item.content?.[0]?.text ?? ''));
        break;
      }
      default:
        break;
    }
  }

  get tools(): string[] {
    const last = this.sessionUpdates[this.sessionUpdates.length - 1] as { session?: { tools?: Array<{ name?: string }> } } | undefined;
    return (last?.session?.tools ?? []).map((t) => String(t.name));
  }

  get instructions(): string {
    const last = this.sessionUpdates[this.sessionUpdates.length - 1] as { session?: { instructions?: string } } | undefined;
    return last?.session?.instructions ?? '';
  }

  private next(prefix: string): string {
    this.seq += 1;
    return `${prefix}${this.seq.toString().padStart(4, '0')}`;
  }

  /** Heather speaks one line (audio transcript deltas, then done). */
  heatherSays(text: string): void {
    const responseId = this.next('resp_');
    const itemId = this.next('item_h');
    this.socket.deliver({ type: 'response.created', response: { id: responseId } });
    this.socket.deliver({ type: 'response.output_item.added', response_id: responseId, item: { id: itemId, type: 'message', role: 'assistant' } });
    const parts = splitInThree(text);
    for (const delta of parts) {
      this.socket.deliver({ type: 'response.output_audio_transcript.delta', response_id: responseId, item_id: itemId, output_index: 0, content_index: 0, delta });
    }
    this.socket.deliver({ type: 'response.output_audio_transcript.done', response_id: responseId, item_id: itemId, output_index: 0, content_index: 0, transcript: text });
    this.socket.deliver({ type: 'response.done', response: { id: responseId, status: 'completed' } });
  }

  /** The other party speaks (VAD, commit, transcription deltas, completed). */
  otherSays(text: string): void {
    const itemId = this.next('item_o');
    this.socket.deliver({ type: 'input_audio_buffer.speech_started', item_id: itemId, audio_start_ms: 0 });
    this.socket.deliver({ type: 'input_audio_buffer.speech_stopped', item_id: itemId, audio_end_ms: 1000 });
    this.socket.deliver({ type: 'input_audio_buffer.committed', item_id: itemId, previous_item_id: null });
    for (const delta of splitInThree(text)) {
      this.socket.deliver({ type: 'conversation.item.input_audio_transcription.delta', item_id: itemId, content_index: 0, delta });
    }
    this.socket.deliver({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, content_index: 0, transcript: text });
  }

  /** Heather calls a tool; resolves with the bridge's function_call_output (or null). */
  async heatherCallsTool(name: string, args: string | Record<string, unknown>): Promise<string | null> {
    const responseId = this.next('resp_');
    const itemId = this.next('item_f');
    const callId = this.next('call_');
    this.socket.deliver({ type: 'response.created', response: { id: responseId } });
    this.socket.deliver({ type: 'response.output_item.added', response_id: responseId, item: { id: itemId, type: 'function_call', name, call_id: callId } });
    this.socket.deliver({
      type: 'response.function_call_arguments.done',
      response_id: responseId,
      item_id: itemId,
      output_index: 0,
      call_id: callId,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    });
    this.socket.deliver({ type: 'response.done', response: { id: responseId, status: 'completed' } });
    // The reply needs database round trips on the real clock (the developer demo).
    await this.clock.waitUntil(() => this.outputs.has(callId), TOOL_REPLY_WAIT_MS);
    return this.outputs.get(callId) ?? null;
  }
}

function splitInThree(text: string): string[] {
  const words = text.split(' ');
  const size = Math.max(1, Math.ceil(words.length / 3));
  const parts: string[] = [];
  for (let i = 0; i < words.length; i += size) parts.push(words.slice(i, i + size).join(' ') + (i + size < words.length ? ' ' : ''));
  return parts;
}

/** Fake hang-up: records the request and, unless told to fail, plays out the end of the call. */
export class FakeTelephony implements TelephonyPort {
  readonly hangups: string[] = [];
  failNext = false;

  constructor(private readonly onHangup: (callSid: string) => void) {}

  async hangUp(callSid: string): Promise<{ ok: true } | { ok: false; code: string }> {
    this.hangups.push(callSid);
    if (this.failNext) {
      this.failNext = false;
      return { ok: false, code: 'synthetic_hangup_failed' };
    }
    this.onHangup(callSid);
    return { ok: true };
  }
}

/** In-memory routing (the simulation): records follow-up items and notifications. */
export class RecordingRouting implements SupervisionRoutingPort {
  readonly items: Array<{ id: string; patientId: string; description: string }> = [];
  readonly notifications: Array<{ kind: string; title: string; ownerUserId: string | null; organizationId: string; synthetic: boolean }> = [];

  constructor(private readonly nextId: () => string, private readonly names: ReadonlyMap<string, string>) {}

  async createFollowUpItem(input: { patientId: string; description: string }): Promise<{ id: string }> {
    const id = this.nextId();
    this.items.push({ id, ...input });
    return { id };
  }

  async notifyOwner(input: Parameters<SupervisionRoutingPort['notifyOwner']>[0]): Promise<void> {
    this.notifications.push({ kind: input.kind, title: input.title, ownerUserId: input.ownerUserId, organizationId: input.organizationId, synthetic: input.synthetic });
  }

  async ownerDisplayName(userId: string | null): Promise<string | null> {
    return userId ? this.names.get(userId) ?? null : null;
  }
}
