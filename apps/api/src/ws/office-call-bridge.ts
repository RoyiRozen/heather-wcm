/**
 * The office-call voice bridge core: Twilio Media Stream ↔ OpenAI Realtime for
 * calls Heather makes to offices (coordinators, clinics, pharmacies, suppliers).
 *
 * Until Nov 2026 this lived twice, as copy-paste siblings in
 * ws/coordinator-call.ts and ws/clinic-call.ts. It is now one core; each of
 * those files only says which RAIL it is (which task row, which flag, which
 * persona builder, which outcome handler).
 *
 * OFFICE_PHONE_NAV_MODE (packages/triage/src/office-line/settings.ts):
 *   off    byte-identical to the two old bridges (ws/__tests__/office-call-bridges.test.ts)
 *   shadow a line listener + tracker run beside the call and log what they would do
 *   on     Heather's voice model hears only people: the line session handles
 *          phone menus (keys pressed through Twilio by closing the stream and
 *          reconnecting it to this same session), hold, and voicemail
 *
 * Deliberately separate from ws/realtime.ts (the patient pipeline): different
 * persona, different tools, no patient identity gate.
 *
 * Live call supervision (FEATURE_LIVE_CALL_SUPERVISION, default off): when a
 * rail's loaded brief carries a supervision binding (only a workflow that
 * passed the enablement gate; today the synthetic demo, never a real
 * coordinator request or a clinic call), a SupervisedBridgeSession rides on
 * this bridge: authenticated stream, live transcript, truthful status, the
 * ask_care_manager tool and End Call. Every supervision hook below is a no-op
 * when `state.sup` is null, so an unsupervised call's frames, tools, tool
 * handling and logs are unchanged. A supervised call runs only with phone
 * navigation off: in shadow mode it skips the line (no second transcription),
 * and with navigation on it is refused before the voice model connects (key
 * press reconnects and the voice gate have not been reviewed with
 * supervision). The sockets, the bridge's own two timers, the phone-navigation
 * setting and the supervision attach are injectable, so the synthetic runner
 * and the tests drive this exact class with fake sockets.
 */

import { Buffer } from 'buffer';
import type { IncomingMessage } from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { createLogger } from '../../../../packages/common/src/logger';
import { realtimeUsageStatus, recordLlmUsage, usageFromRealtime } from '../../../../packages/models/src/llm-usage';
import { estimateLlmCostUsd } from '../../../../packages/models/src/llm-prices';
import { CLINIC_CALL_TOOLS } from '../../../../packages/triage/src/clinic-call-prompts';
import { officeCallLimits, officePhoneNavMode, type OfficePhoneNavMode } from '../../../../packages/triage/src/office-line/settings';
import { PRESS_KEYS_TOOL } from '../../../../packages/triage/src/office-line/tools';
import type { RealtimeFunctionTool } from '../../../../packages/triage/src/call-supervision/questions';
import { createVoiceClient } from '../../../../packages/transport/src/voice-client';
import type { BridgeControls, SupervisedBridgeSession, SupervisionBinding } from '../lib/call-supervision/live-session';
import type { ClinicCallOutcome } from '../lib/consumer-clinic-call';
import { isFeatureEnabled } from '../lib/feature-flags';
import { openAiLineTranscriber, type LineTranscribe } from '../lib/office-line/listener';
import { officeCallRegistry } from '../lib/office-line/registry';
import { OfficeLineSession, type OfficeLineContext, type OfficeLineFinish } from '../lib/office-line/session';

const OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2';
const MAX_CALL_MS = 15 * 60_000;
/** After a key press, the reconnected stream must arrive within this. */
const RESTREAM_GRACE_MS = 10_000;
/** After the line opens to a person, Heather answers within this even if VAD has not fired. */
const GATE_REPLY_FALLBACK_MS = 1_500;
/** Keep a closed call's next step around for Twilio's stream-ended request. */
const UNREGISTER_AFTER_CLOSE_MS = 30_000;

type TwilioStart = { streamSid: string; callSid: string; customParameters?: Record<string, string> };
type TwilioMessage =
  | { event: 'start'; start: TwilioStart; streamSid: string }
  | { event: 'media'; media: { payload: string }; streamSid: string }
  | { event: 'stop'; streamSid: string }
  | { event: 'mark'; streamSid: string; mark?: { name?: string } };

/** The socket surface the bridge uses (a real `ws` WebSocket, or a fake in the synthetic runner and the tests). */
export interface BridgeSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

/** What the core takes from outside. Defaults: the real socket, timers, setting and flag. */
export interface OfficeCallBridgeDeps {
  /** The realtime voice model socket, or null when no API key is configured. */
  openRealtimeSocket(): BridgeSocket | null;
  /** The bridge's own two timers (call ceiling, goodbye fallback). Phone-navigation timers stay real. */
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** OFFICE_PHONE_NAV_MODE for a new call. */
  navMode(): OfficePhoneNavMode;
  /** FEATURE_LIVE_CALL_SUPERVISION. */
  supervisionEnabled(): boolean;
  attachSupervision(input: {
    binding: SupervisionBinding;
    token: unknown;
    callSid: string | null;
    streamSid: string;
    controls: BridgeControls;
  }): Promise<SupervisedBridgeSession | null>;
}

export function defaultOfficeCallBridgeDeps(): OfficeCallBridgeDeps {
  return {
    openRealtimeSocket: () => {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) return null;
      return new WebSocket(OPENAI_REALTIME_URL, { headers: { Authorization: `Bearer ${apiKey}` } });
    },
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    navMode: () => officePhoneNavMode(),
    supervisionEnabled: () => isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION'),
    attachSupervision: async (input) => {
      const { SupervisedBridgeSession } = await import('../lib/call-supervision/live-session');
      const { defaultLiveSessionDeps } = await import('../lib/call-supervision/runtime');
      return SupervisedBridgeSession.attach(input, defaultLiveSessionDeps());
    },
  };
}

export interface OfficeCallLoadedBrief {
  instructions: string;
  brief: Record<string, unknown>;
  /** The patient this call is for, when the rail knows it cheaply (usage rows). */
  patientId: string | null;
  /** Extra fields for the "bridge started" log line. */
  logFields: Record<string, unknown>;
  /** What the line rules need (shadow/on only). Never spoken, never logged. */
  lineContext?: Omit<OfficeLineContext, 'voicemailCallbackNumber'>;
  /** Live call supervision: only a workflow that passed the enablement gate. Absent or null = unsupervised. */
  supervision?: SupervisionBinding | null;
}

/** What makes one rail different from the other. Everything else is shared. */
export interface OfficeCallRail {
  rail: 'coordinator' | 'clinic';
  loggerName: string;
  /** "Coordinator" | "Clinic", used in log lines. */
  label: string;
  /** The Twilio stream parameter that carries this rail's task id. */
  idParam: 'requestId' | 'actionId';
  missingIdReason: string;
  missingBriefMessage: string;
  flag: 'FEATURE_COORDINATOR_BOOKING' | 'FEATURE_CONSUMER_AGENT';
  usageFeature: 'coordinator_call_voice' | 'clinic_call_voice';
  /** Transcript label for what the office said. */
  heardLabel: string;
  outcomeHandlerName: string;
  /** officeNav: render the phone-navigation persona. withLineContext: also return lineContext (shadow/on). */
  loadBrief(taskId: string, opts: { officeNav: boolean; withLineContext: boolean }): Promise<OfficeCallLoadedBrief | null>;
  persistTranscript(taskId: string, transcript: string): Promise<void>;
  handleOutcome(taskId: string, outcome: ClinicCallOutcome, opts: { transcript: string }): Promise<void>;
}

interface BridgeState {
  twilio: BridgeSocket;
  openai: BridgeSocket | null;
  streamSid: string | null;
  callSid: string | null;
  taskId: string | null;
  patientId: string | null;
  transcript: string[];
  outcomeReported: boolean;
  greetingSent: boolean;
  ending: boolean;
  closed: boolean;
  /** Why the bridge closed (first reason wins); lets a late supervision attach record it truthfully. */
  closeReason: string | null;
  timer: unknown | null;
  /** The supervision session for a supervised call; null for every other call. */
  sup: SupervisedBridgeSession | null;
  // OFFICE_PHONE_NAV_MODE shadow/on only.
  navMode: OfficePhoneNavMode;
  line: OfficeLineSession | null;
  restreamPending: boolean;
  restreamTimer: NodeJS.Timeout | null;
  gateReplyTimer: NodeJS.Timeout | null;
  responseSinceGate: boolean;
  allowNextResponseAudio: boolean;
  allowedResponses: Set<string>;
  spendUsd: number;
}

function buildSessionUpdate(instructions: string, extraTools: readonly unknown[] = []) {
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: 'gpt-realtime-2',
      output_modalities: ['audio'],
      instructions,
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          transcription: { model: 'gpt-4o-transcribe' },
          noise_reduction: { type: 'far_field' },
          turn_detection: { type: 'server_vad', threshold: 0.6, prefix_padding_ms: 300, silence_duration_ms: 600, interrupt_response: true, create_response: true },
        },
        output: { format: { type: 'audio/pcmu' }, voice: 'marin' },
      },
      tools: extraTools.length > 0 ? [...CLINIC_CALL_TOOLS, ...extraTools] : CLINIC_CALL_TOOLS,
      tool_choice: 'auto',
    },
  };
}

/** Test seam: the exact session.update a call sends (an unsupervised call's is pinned byte-identical). */
export function buildOfficeCallSessionUpdateForTests(instructions: string, extraTools: readonly RealtimeFunctionTool[] = []) {
  return buildSessionUpdate(instructions, extraTools);
}

function send(ws: BridgeSocket | null, payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

/** Test seam: the line listener's transcriber (default: OpenAI's transcription API). */
let transcriberOverride: ((ctx: { taskId: string; patientId: string | null }) => LineTranscribe) | null = null;
export function setOfficeLineTranscriber(factory: ((ctx: { taskId: string; patientId: string | null }) => LineTranscribe) | null): void {
  transcriberOverride = factory;
}

export class OfficeCallRealtimeServer {
  private wsServer = new WebSocketServer({ noServer: true });
  private readonly logger: ReturnType<typeof createLogger>;
  private readonly deps: OfficeCallBridgeDeps;

  constructor(
    private readonly rail: OfficeCallRail,
    deps?: Partial<OfficeCallBridgeDeps>
  ) {
    this.logger = createLogger(rail.loggerName);
    this.deps = { ...defaultOfficeCallBridgeDeps(), ...(deps ?? {}) };
    this.wsServer.on('connection', (ws) => this.handleConnection(ws));
  }

  /**
   * Run one call over an already-open media socket. Twilio connections arrive
   * through handleUpgrade; the synthetic runner and the tests call this with a
   * fake media socket (the same code path from here on).
   */
  acceptMediaSocket(twilio: BridgeSocket): void {
    this.handleConnection(twilio);
  }

  /** Open media sockets on this rail: the calls a restart would cut. */
  getActiveCalls(): number {
    return this.wsServer.clients.size;
  }

  handleUpgrade(request: IncomingMessage, socket: any, head: Buffer): void {
    if (!isFeatureEnabled(this.rail.flag)) {
      socket.destroy();
      return;
    }
    this.wsServer.handleUpgrade(request, socket, head, (ws) => this.wsServer.emit('connection', ws, request));
  }

  private idFields(state: BridgeState): Record<string, unknown> {
    return { [this.rail.idParam]: state.taskId };
  }

  private async persistTranscript(state: BridgeState): Promise<void> {
    if (!state.taskId) return;
    await this.rail.persistTranscript(state.taskId, state.transcript.join('\n').slice(0, 40_000)).catch(() => undefined);
  }

  private async handleFunctionCall(state: BridgeState, name: string, callId: string, argsJson: string): Promise<void> {
    if (state.sup) {
      await this.handleSupervisedFunctionCall(state, state.sup, name, callId, argsJson);
      return;
    }
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(argsJson || '{}');
    } catch {
      args = {};
    }
    let result = 'ok';
    if (name === 'press_keys' && state.line) {
      // A person asked Heather to press a key. The server checks it; Heather is
      // not asked to speak after (the reconnect follows).
      result = state.line.pressFromTool(String(args.keys ?? ''));
      send(state.openai, { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: result } });
      return;
    }
    if (name === 'report_call_outcome' && state.taskId) {
      const outcome = { ...(args as unknown as ClinicCallOutcome), source: 'tool' as const };
      state.outcomeReported = true;
      await this.persistTranscript(state);
      await this.rail.handleOutcome(state.taskId, outcome, { transcript: state.transcript.join('\n') }).catch((error) => {
        this.logger.error(`${this.rail.outcomeHandlerName} failed`, error, this.idFields(state));
      });
      result = 'recorded';
    } else if (name === 'end_call') {
      result = 'ending';
      this.startEndCall(state);
    }
    send(state.openai, { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: result } });
    if (name !== 'end_call') send(state.openai, { type: 'response.create' });
  }

  private startEndCall(state: BridgeState): void {
    state.ending = true;
    // Close only once Twilio has actually finished PLAYING the goodbye. OpenAI
    // streams the audio to Twilio far faster than the phone plays it, so a fixed
    // timer clips a long goodbye. Send a mark and close when Twilio echoes it
    // back (playback complete); keep a generous fallback in case it never does.
    send(state.twilio, { event: 'mark', streamSid: state.streamSid, mark: { name: 'end-call' } });
    if (state.timer) this.deps.clearTimer(state.timer);
    state.timer = this.deps.setTimer(() => this.closeBridge(state, 'end_call_fallback'), 20000);
  }

  /**
   * A supervised call's tool call: the session validates strictly and decides;
   * an unknown tool or malformed arguments do nothing but return a refusal.
   */
  private async handleSupervisedFunctionCall(
    state: BridgeState,
    sup: SupervisedBridgeSession,
    name: string,
    callId: string,
    argsJson: string
  ): Promise<void> {
    const decision = await sup.onToolCall(name, argsJson);
    if (decision.kind === 'report_outcome' && state.taskId) {
      const outcome = { ...(decision.outcome as unknown as ClinicCallOutcome), source: 'tool' as const };
      state.outcomeReported = true;
      await this.persistTranscript(state);
      await this.rail.handleOutcome(state.taskId, outcome, { transcript: state.transcript.join('\n') }).catch((error) => {
        this.logger.error('Supervised call outcome handler failed', error, this.idFields(state));
      });
    }
    if (decision.kind === 'end_call') this.startEndCall(state);
    send(state.openai, { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: decision.output } });
    if (decision.kind !== 'end_call' && decision.respond) send(state.openai, { type: 'response.create' });
  }

  private supervisionControls(state: BridgeState): BridgeControls {
    return {
      sendToModel: (payload) => send(state.openai, payload),
      clearPlayback: () => send(state.twilio, { event: 'clear', streamSid: state.streamSid }),
      sendMark: (name) => send(state.twilio, { event: 'mark', streamSid: state.streamSid, mark: { name } }),
      closeMedia: (reason) => this.closeBridge(state, reason),
    };
  }

  private closeBridge(state: BridgeState, reason: string): void {
    if (state.closed) return;
    state.closed = true;
    state.closeReason = reason;
    if (state.timer) this.deps.clearTimer(state.timer);
    if (state.restreamTimer) clearTimeout(state.restreamTimer);
    if (state.gateReplyTimer) clearTimeout(state.gateReplyTimer);
    this.logger.info(`${this.rail.label} call bridge closing`, {
      ...this.idFields(state),
      callSid: state.callSid,
      reason,
      transcriptLines: state.transcript.length,
    });
    if (state.line) {
      state.line.stop();
      this.logger.info(`${this.rail.label} call line summary`, {
        callflowEvent: 'office_call.summary',
        ...this.idFields(state),
        callSid: state.callSid,
        mode: state.navMode,
        reason,
        spendUsd: Number(state.spendUsd.toFixed(4)),
        ...state.line.summary(),
      });
      const callSid = state.callSid;
      if (callSid) setTimeout(() => officeCallRegistry.unregister(callSid), UNREGISTER_AFTER_CLOSE_MS).unref?.();
    }
    void this.persistTranscript(state);
    if (state.sup) void state.sup.onBridgeClosed(reason).catch(() => undefined);
    try {
      state.openai?.close();
    } catch {
      /* ignore */
    }
    try {
      state.twilio.close();
    } catch {
      /* ignore */
    }
  }

  private connectOpenAI(state: BridgeState, instructions: string): void {
    const openai = this.deps.openRealtimeSocket();
    if (!openai) {
      this.logger.error(`${this.rail.label} call: OPENAI_API_KEY missing`, new Error('no key'));
      this.closeBridge(state, 'no_api_key');
      return;
    }
    state.openai = openai;
    const nav = state.navMode === 'on';
    const supTools = state.sup ? state.sup.extraTools() : [];
    const suffix = state.sup ? state.sup.instructionsSuffix() : '';
    const sessionInstructions = suffix ? `${instructions}\n\n${suffix}` : instructions;
    const extraTools = nav ? [PRESS_KEYS_TOOL, ...supTools] : supTools;
    openai.on('open', () => {
      // Only apply the persona here. The opening greeting is deferred to the
      // `session.updated` ack (below): a response-level `instructions` field would
      // REPLACE the session persona for that turn, so greeting before the persona
      // is applied makes Heather open as the base model ("ChatGPT") and only
      // re-introduce as Heather on the next (persona-backed) turn.
      send(openai, buildSessionUpdate(sessionInstructions, extraTools));
    });
    openai.on('message', (raw: WebSocket.RawData) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (state.sup) state.sup.onRealtimeEvent(msg);
      switch (msg.type) {
        case 'session.updated':
          // Persona is now live: Heather (the caller) opens the call exactly once,
          // WITHOUT a response-level instruction override so the persona drives the
          // greeting (the persona already contains the one-line intro + IVR rule).
          // With phone navigation on she says nothing until a person is on the line.
          if (!state.greetingSent) {
            state.greetingSent = true;
            if (!nav) send(openai, { type: 'response.create' });
          }
          break;
        case 'response.created':
          if (state.line) {
            state.responseSinceGate = true;
            if (state.allowNextResponseAudio && msg.response?.id) {
              state.allowedResponses.add(String(msg.response.id));
              state.allowNextResponseAudio = false;
            }
          }
          break;
        case 'input_audio_buffer.speech_started':
          // With phone navigation on, barge-in only matters while talking with a person.
          if (nav && state.line && !state.line.isGateOpen()) break;
          // Barge-in: stop Heather's audio on the phone and cancel the response.
          send(state.twilio, { event: 'clear', streamSid: state.streamSid });
          send(openai, { type: 'response.cancel' });
          break;
        case 'response.output_audio.delta':
        case 'response.audio.delta':
          // A supervised call the care team is ending plays nothing more (unsupervised calls: unchanged).
          if (state.sup?.isMuted()) break;
          // Heather's voice reaches the phone only while a person is on the line,
          // or for the one deliberate "Hello?" / menu word.
          if (nav && state.line && !state.line.isGateOpen() && !state.allowedResponses.has(String(msg.response_id ?? ''))) break;
          if (state.streamSid && msg.delta) send(state.twilio, { event: 'media', streamSid: state.streamSid, media: { payload: msg.delta } });
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (msg.transcript) state.transcript.push(`${this.rail.heardLabel}: ${String(msg.transcript).trim()}`);
          break;
        case 'response.output_audio_transcript.done':
        case 'response.audio_transcript.done':
          if (msg.transcript) state.transcript.push(`HEATHER: ${String(msg.transcript).trim()}`);
          break;
        case 'response.function_call_arguments.done':
          void this.handleFunctionCall(state, msg.name, msg.call_id, msg.arguments);
          break;
        case 'response.done': {
          const usage = usageFromRealtime(msg.response?.usage);
          recordLlmUsage({
            feature: this.rail.usageFeature,
            model: 'gpt-realtime-2',
            usage,
            status: realtimeUsageStatus(msg.response?.status),
            // Attribute spend to the call: the task id is this call's session.
            sessionId: state.taskId,
            ...(state.patientId ? { patientId: state.patientId } : {}),
          });
          if (state.line && usage) {
            state.spendUsd += estimateLlmCostUsd('gpt-realtime-2', usage) ?? 0;
            if (state.spendUsd > officeCallLimits().spendCapUsd) state.line.limitReached('spend_cap');
          }
          break;
        }
        case 'error':
          if (msg.error?.code !== 'response_cancel_not_active') this.logger.warn(`${this.rail.label} call OpenAI error`, { error: msg.error });
          break;
        default:
          break;
      }
    });
    openai.on('close', () => this.closeBridge(state, 'openai_closed'));
    openai.on('error', (error: Error) => {
      this.logger.error(`${this.rail.label} call OpenAI socket error`, error, this.idFields(state));
      this.closeBridge(state, 'openai_error');
    });
  }

  // ---------------------------------------------------------------------------
  // Phone navigation (OFFICE_PHONE_NAV_MODE shadow/on)
  // ---------------------------------------------------------------------------

  private startLine(state: BridgeState, loaded: OfficeCallLoadedBrief): void {
    if (state.navMode === 'off' || !loaded.lineContext || !state.callSid || !state.taskId) return;
    const taskId = state.taskId;
    const callSid = state.callSid;
    const transcribe = transcriberOverride
      ? transcriberOverride({ taskId, patientId: state.patientId })
      : openAiLineTranscriber({ sessionId: taskId, patientId: state.patientId });
    const mode = state.navMode;
    const line = new OfficeLineSession(
      mode,
      {
        now: () => Date.now(),
        openGate: (replay) => this.openGate(state, replay),
        closeGate: () => this.closeGate(state),
        speakOnly: (words) => this.speakOnly(state, words),
        pressKeys: (keys) => this.pressKeys(state, keys),
        finish: (how, outcome) => this.finishLine(state, how, outcome),
        wrapUp: () =>
          send(state.openai, {
            type: 'response.create',
            response: { instructions: 'Wrap up now: briefly thank them, say a short goodbye out loud, then call end_call.' },
          }),
        noteTranscript: (text) => state.transcript.push(text),
      },
      { ...loaded.lineContext, voicemailCallbackNumber: process.env.OFFICE_CALL_CALLBACK_NUMBER?.trim() || null },
      officeCallLimits(),
      transcribe,
      { rail: this.rail.rail, taskId, callSid }
    );
    state.line = line;
    officeCallRegistry.register(callSid, {
      taskId,
      rail: this.rail.rail,
      onAmd: (answeredBy) => line.amd(answeredBy),
      adopt: (ws, start) => this.adoptRestream(state, ws as BridgeSocket, start),
    });
    line.start();
  }

  private openGate(state: BridgeState, replay: string[]): void {
    for (const payload of replay) send(state.openai, { type: 'input_audio_buffer.append', audio: payload });
    state.responseSinceGate = false;
    if (state.gateReplyTimer) clearTimeout(state.gateReplyTimer);
    state.gateReplyTimer = setTimeout(() => {
      if (!state.responseSinceGate && !state.closed) send(state.openai, { type: 'response.create' });
    }, GATE_REPLY_FALLBACK_MS);
  }

  private closeGate(state: BridgeState): void {
    send(state.twilio, { event: 'clear', streamSid: state.streamSid });
    send(state.openai, { type: 'response.cancel' });
    send(state.openai, { type: 'input_audio_buffer.clear' });
  }

  private speakOnly(state: BridgeState, words: string): void {
    state.allowNextResponseAudio = true;
    send(state.openai, {
      type: 'response.create',
      response: { instructions: `Say exactly this and nothing else: "${words.replace(/"/g, '')}"`, tool_choice: 'none' },
    });
  }

  /** Decide on close: record "press these keys", close Twilio's stream, reattach the new one. */
  private pressKeys(state: BridgeState, keys: string): void {
    if (!state.callSid || state.restreamPending || state.ending || state.closed) return;
    const token = officeCallRegistry.issueRestreamToken(state.callSid);
    if (!token) return;
    officeCallRegistry.planStreamEnd(state.callSid, { type: 'press', keys, restreamToken: token });
    state.restreamPending = true;
    state.restreamTimer = setTimeout(() => this.restreamFailed(state), RESTREAM_GRACE_MS);
    send(state.openai, { type: 'response.cancel' });
    try {
      state.twilio.close();
    } catch {
      /* ignore */
    }
  }

  private adoptRestream(state: BridgeState, ws: BridgeSocket, start: { streamSid: string; callSid: string }): void {
    if (state.restreamTimer) clearTimeout(state.restreamTimer);
    state.restreamTimer = null;
    state.restreamPending = false;
    state.twilio = ws;
    state.streamSid = start.streamSid;
    this.attachTwilio(state, ws);
    this.logger.info(`${this.rail.label} call stream reattached after keys`, {
      callflowEvent: 'office_call.restream',
      ...this.idFields(state),
      callSid: state.callSid,
    });
  }

  private restreamFailed(state: BridgeState): void {
    if (!state.restreamPending || state.closed) return;
    state.restreamPending = false;
    this.logger.warn(`${this.rail.label} call stream did not come back after keys`, { ...this.idFields(state), callSid: state.callSid });
    if (state.callSid) void createVoiceClient().endCall(state.callSid).catch(() => undefined);
    this.finishLine(state, { step: 'hangup' }, {
      reached: 'no_answer',
      summary: 'The call dropped on our side.',
      nextStep: 'Retry shortly.',
      source: 'line_tracker',
      line: { result: 'call_failed', endedIn: state.line?.tracker.endedFrom ?? 'menu', keys: state.line?.summary().keys ?? [] },
    });
  }

  private finishLine(state: BridgeState, how: OfficeLineFinish, outcome: Record<string, unknown>): void {
    if (state.closed || !state.taskId) return;
    if (state.callSid) {
      officeCallRegistry.planStreamEnd(state.callSid, how.step === 'voicemail' ? { type: 'voicemail', message: how.message } : { type: 'hangup' });
    }
    officeCallRegistry.markFinalizing(state.taskId);
    state.outcomeReported = true;
    const taskId = state.taskId;
    void this.persistTranscript(state).then(() =>
      this.rail
        .handleOutcome(taskId, outcome as unknown as ClinicCallOutcome, { transcript: state.transcript.join('\n') })
        .catch((error) => this.logger.error(`${this.rail.outcomeHandlerName} failed`, error, this.idFields(state)))
    );
    const line = (outcome.line ?? {}) as { result?: string };
    this.closeBridge(state, `line_${line.result ?? 'end'}`);
  }

  // ---------------------------------------------------------------------------
  // Twilio side
  // ---------------------------------------------------------------------------

  private attachTwilio(state: BridgeState, ws: BridgeSocket): void {
    ws.on('message', (raw: WebSocket.RawData) => {
      if (state.twilio !== ws) return; // a retired socket (before a key press reconnect)
      let msg: TwilioMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.event === 'media') {
        if (state.sup) state.sup.onTwilioMedia();
        if (state.line) {
          state.line.onMedia(msg.media.payload);
          // Heather's voice model hears only people.
          if (state.line.mode === 'on' && !state.line.isGateOpen()) return;
        }
        send(state.openai, { type: 'input_audio_buffer.append', audio: msg.media.payload });
      } else if (msg.event === 'mark') {
        if (state.sup) {
          state.sup.onTwilioMark(msg.mark?.name);
          // Only the goodbye mark ends a supervised call (supervision adds playback marks).
          if (state.ending && msg.mark?.name === 'end-call') this.closeBridge(state, 'goodbye_played');
        } else if (state.ending) {
          // Twilio echoes our end-of-call mark once the goodbye has finished playing.
          this.closeBridge(state, 'goodbye_played');
        }
      } else if (msg.event === 'stop') {
        if (state.restreamPending) return; // our own close for a key press
        this.closeBridge(state, 'twilio_stop');
      }
    });
    ws.on('close', () => {
      if (state.twilio !== ws || state.restreamPending) return;
      this.closeBridge(state, 'twilio_closed');
    });
    ws.on('error', (error: Error) => {
      if (state.twilio !== ws) return;
      this.logger.error(`${this.rail.label} call Twilio socket error`, error, this.idFields(state));
      if (!state.restreamPending) this.closeBridge(state, 'twilio_error');
    });
  }

  private handleConnection(twilio: BridgeSocket): void {
    const navMode = this.deps.navMode();
    const state: BridgeState = {
      twilio,
      openai: null,
      streamSid: null,
      callSid: null,
      taskId: null,
      patientId: null,
      transcript: [],
      outcomeReported: false,
      greetingSent: false,
      ending: false,
      closed: false,
      closeReason: null,
      timer: null,
      sup: null,
      navMode,
      line: null,
      restreamPending: false,
      restreamTimer: null,
      gateReplyTimer: null,
      responseSinceGate: false,
      allowNextResponseAudio: false,
      allowedResponses: new Set(),
      spendUsd: 0,
    };
    state.timer = this.deps.setTimer(() => this.closeBridge(state, 'max_call_duration'), navMode === 'on' ? officeCallLimits().callMs : MAX_CALL_MS);
    // The start frame is handled here (it decides whether this socket is a new
    // call or a reconnect after a key press); everything after by attachTwilio.
    const onStart = (raw: WebSocket.RawData) => {
      let msg: TwilioMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.event !== 'start') return;
      twilio.off('message', onStart);
      const restreamToken = msg.start.customParameters?.restream;
      if (restreamToken) {
        // A reconnect after a key press: this socket joins the call that pressed.
        if (state.timer) this.deps.clearTimer(state.timer);
        state.closed = true;
        const adopted = officeCallRegistry.adoptRestream(msg.start.callSid, restreamToken, twilio, msg.start);
        if (!adopted) {
          this.logger.warn(`${this.rail.label} call reconnect refused`, { callSid: msg.start.callSid });
          try {
            twilio.close();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      state.streamSid = msg.start.streamSid;
      state.callSid = msg.start.callSid;
      state.taskId = msg.start.customParameters?.[this.rail.idParam] ?? null;
      if (!state.taskId) {
        this.closeBridge(state, this.rail.missingIdReason);
        return;
      }
      const taskId = state.taskId;
      const params = msg.start.customParameters ?? {};
      void this.rail.loadBrief(taskId, { officeNav: navMode === 'on', withLineContext: navMode !== 'off' }).then(async (loaded) => {
        if (!loaded) {
          this.logger.warn(this.rail.missingBriefMessage, this.idFields(state));
          this.closeBridge(state, 'no_brief');
          return;
        }
        if (loaded.supervision) {
          // A supervised call must authenticate its stream or not run at all.
          if (!this.deps.supervisionEnabled()) {
            this.closeBridge(state, 'supervision_disabled');
            return;
          }
          if (navMode === 'on') {
            // Phone navigation reconnects the stream for key presses and gates what
            // Heather hears; that has not been reviewed with supervision.
            this.closeBridge(state, 'supervision_phone_nav_on');
            return;
          }
          const sup = await this.deps
            .attachSupervision({
              binding: loaded.supervision,
              token: params.supervisionToken,
              callSid: state.callSid,
              streamSid: state.streamSid as string,
              controls: this.supervisionControls(state),
            })
            .catch(() => null);
          if (!sup) {
            this.closeBridge(state, 'supervision_refused');
            return;
          }
          if (state.closed) {
            // The stream ended while supervision was attaching: record the real reason (a stop frame is not a drop).
            void sup.onBridgeClosed(state.closeReason ?? 'twilio_closed');
            return;
          }
          state.sup = sup;
        }
        this.logger.info(`${this.rail.label} call bridge started`, {
          ...this.idFields(state),
          callSid: state.callSid,
          ...loaded.logFields,
        });
        state.patientId = loaded.patientId;
        // A supervised call never runs the line (shadow would add a second transcription).
        if (!state.sup) this.startLine(state, loaded);
        this.connectOpenAI(state, loaded.instructions);
      });
    };
    twilio.on('message', onStart);
    this.attachTwilio(state, twilio);
  }
}
