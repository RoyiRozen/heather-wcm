import { Buffer } from 'buffer';
import { IncomingMessage } from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  VOICE_LAB_SCENARIO,
  VOICE_LAB_SYSTEM_PROMPT,
  buildDemoSlots,
  normalizeBookArgs,
  normalizeLookupArgs,
} from './scenario';
import { voiceLabStore } from './store';
import { processEscalationToolCall } from '../../../../packages/triage/src/escalation-detector';
import { processTriageEscalationToolCall } from '../../../../packages/triage/src/escalation-triage-tool';
import { getPlaygroundVoiceRealtimeTools } from '../lib/playground-voice-profile';
import type { VoiceLabNoiseReduction } from './store';

const logger = createLogger('voice-lab-ws');
const audioTraceEnabled = () => process.env.VOICE_AUDIO_TRACE === '1';

type TwilioInboundMessage =
  | {
      event: 'start';
      start: {
        streamSid: string;
        callSid: string;
        customParameters?: Record<string, string>;
      };
      streamSid: string;
    }
  | {
      event: 'media';
      media: { payload: string; timestamp?: string };
      streamSid: string;
    }
  | {
      event: 'mark';
      mark?: { name?: string };
      streamSid: string;
    }
  | {
      event: 'stop';
      streamSid: string;
    };

type OpenAIMessage = Record<string, any>;

interface BridgeState {
  twilioSocket: WebSocket;
  openAiSocket: WebSocket | null;
  streamSid: string | null;
  callSid: string | null;
  sessionId: string | null;
  currentAssistantItemId: string | null;
  currentAssistantResponseId: string | null;
  currentAssistantAudioMs: number;
  latestMediaTimestampMs: number;
  responseStartTimestampMs: number | null;
  pendingTwilioMarks: string[];
  pendingTwilioMarkMetadata: Map<
    string,
    {
      sentAtMs: number;
      responseId?: string;
      itemId?: string;
      bytes?: number;
      durationMs?: number;
    }
  >;
  assistantAudioDone: boolean;
  lastAgentTranscript: string;
  pendingRealtimeSpeechStart: boolean;
  audioTraceLastInboundMediaAt?: number;
  audioTraceLastOpenAiAudioDeltaAt?: number;
  audioTraceLastTwilioMediaSendAt?: number;
}

const OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2';

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    name: 'lookup_lab_slots',
    description: 'Look up a few next-week fasting lab slots by day or time preference.',
    parameters: {
      type: 'object',
      properties: {
        preferred_day: {
          type: 'string',
          description: 'Optional preferred day like Tuesday or Thursday.',
        },
        preferred_time_window: {
          type: 'string',
          description: 'Optional preferred time window like afternoon or late afternoon.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'book_lab_slot',
    description: 'Book one previously offered fasting lab slot after the patient clearly chooses it.',
    parameters: {
      type: 'object',
      properties: {
        slot_id: {
          type: 'string',
          description: 'Optional internal slot identifier when already known.',
        },
        chosen_day: {
          type: 'string',
          description: 'The day the caller chose, such as Tuesday or Thursday.',
        },
        chosen_time: {
          type: 'string',
          description: 'The specific spoken time the caller chose, such as 2:30 PM or 4:15.',
        },
        slot_label: {
          type: 'string',
          description:
            'Optional full natural-language slot reference the caller chose, such as "Thursday at 2:30 PM".',
        },
      },
      additionalProperties: false,
    },
  },
];

function normalizeEscalationToolResult(result: string | Record<string, unknown>) {
  if (typeof result !== 'string') {
    return result;
  }
  try {
    return JSON.parse(result) as Record<string, unknown>;
  } catch {
    return {
      status: 'created_or_duplicate',
      escalationId: result,
    };
  }
}

function normalizeSlotReference(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeTimeReference(value: string): string {
  return normalizeSlotReference(value)
    .replace(/\bpm\b/g, 'pm')
    .replace(/\bam\b/g, 'am');
}

function findPendingSlotMatch(
  pendingSlots: ReturnType<typeof voiceLabStore.getPendingSlots>,
  args: { slot_id?: string; chosen_day?: string; chosen_time?: string; slot_label?: string }
) {
  if (args.slot_id) {
    const exactSlot = pendingSlots.find((candidate) => candidate.slotId === args.slot_id);
    if (exactSlot) {
      return exactSlot;
    }
  }

  const normalizedDay = args.chosen_day ? normalizeSlotReference(args.chosen_day) : '';
  const normalizedTime = args.chosen_time ? normalizeTimeReference(args.chosen_time) : '';
  if (normalizedDay || normalizedTime) {
    const structuredMatches = pendingSlots.filter((candidate) => {
      const candidateDay = normalizeSlotReference(candidate.day);
      const candidateLabel = normalizeSlotReference(candidate.label);
      const dayMatches = !normalizedDay || candidateDay.includes(normalizedDay);
      const timeMatches = !normalizedTime || candidateLabel.includes(normalizedTime);
      return dayMatches && timeMatches;
    });
    if (structuredMatches.length === 1) {
      return structuredMatches[0];
    }
  }

  const references = [args.slot_label, args.slot_id]
    .filter((value): value is string => Boolean(value))
    .map(normalizeSlotReference);
  if (references.length === 0) {
    return null;
  }

  return (
    pendingSlots.find((candidate) => {
      const normalizedLabel = normalizeSlotReference(candidate.label);
      const normalizedDay = normalizeSlotReference(candidate.day);
      const labelTokens = normalizedLabel.split(' ');
      return references.some((reference) => {
        if (reference === normalizedLabel) {
          return true;
        }
        if (reference.includes(normalizedLabel) || normalizedLabel.includes(reference)) {
          return true;
        }
        if (reference.includes(normalizedDay) && labelTokens.some((token) => reference.includes(token))) {
          return true;
        }
        return false;
      });
    }) ?? null
  );
}

function buildRealtimeSessionUpdateForSession(sessionId: string | null) {
  const session = sessionId ? voiceLabStore.getSession(sessionId) : null;
  const toolsEnabled = session?.toolsEnabled ?? true;
  const tools =
    session?.mode === 'simple_playground'
      ? getPlaygroundVoiceRealtimeTools(
          session.agentProfile === 'scenario' ? 'simple' : session.agentProfile
        )
      : TOOL_DEFINITIONS;
  const noiseReduction = buildNoiseReductionConfig(session?.noiseReduction || 'off');
  const update = {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: 'gpt-realtime-2',
      output_modalities: ['audio'],
      instructions: session?.prompt || VOICE_LAB_SYSTEM_PROMPT,
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          transcription: { model: 'gpt-4o-transcribe' },
          ...(noiseReduction ? { noise_reduction: noiseReduction } : {}),
          turn_detection: {
            type: 'server_vad',
            threshold: 0.55,
            prefix_padding_ms: 300,
            silence_duration_ms: 450,
            interrupt_response: true,
            create_response: true,
          },
        },
        output: {
          format: { type: 'audio/pcmu' },
          voice: 'marin',
        },
      },
      ...(toolsEnabled
        ? {
            tools,
            tool_choice: 'auto',
          }
        : {}),
    },
  };
  logger.info('Voice lab realtime session configuration', {
    sessionId,
    mode: session?.mode,
    agentProfile: session?.agentProfile,
    outputModalities: update.session.output_modalities,
    model: update.session.model,
    inputNoiseReduction: update.session.audio.input.noise_reduction,
    turnDetection: update.session.audio.input.turn_detection,
    inputAudioFormat: update.session.audio.input.format,
    outputAudioFormat: update.session.audio.output.format,
    voice: update.session.audio.output.voice,
    instructionsLength: update.session.instructions.length,
    toolCount: toolsEnabled ? tools.length : 0,
    toolNames: toolsEnabled ? tools.map((tool) => tool.name) : [],
  });
  return update;
}

function buildNoiseReductionConfig(noiseReduction: VoiceLabNoiseReduction) {
  if (noiseReduction === 'near_field' || noiseReduction === 'far_field') {
    return { type: noiseReduction };
  }
  return null;
}

function parseSessionId(request: IncomingMessage): string | null {
  const host = request.headers.host ?? 'localhost';
  const url = new URL(request.url ?? '/', `http://${host}`);
  return url.searchParams.get('sessionId');
}

function sendJson(socket: WebSocket | null, payload: Record<string, unknown>) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return;
  }
  socket.send(JSON.stringify(payload));
}

function sendTwilioClear(state: BridgeState) {
  if (!state.streamSid) {
    return;
  }
  sendJson(state.twilioSocket, {
    event: 'clear',
    streamSid: state.streamSid,
  });
}

function sendTwilioMark(
  state: BridgeState,
  metadata: {
    responseId?: string;
    itemId?: string;
    bytes?: number;
    durationMs?: number;
  } = {}
) {
  if (!state.streamSid) {
    return;
  }
  const name = `mark-${Date.now()}-${state.pendingTwilioMarks.length + 1}`;
  const sentAtMs = Date.now();
  state.pendingTwilioMarks.push(name);
  state.pendingTwilioMarkMetadata.set(name, {
    sentAtMs,
    ...metadata,
  });
  sendJson(state.twilioSocket, {
    event: 'mark',
    streamSid: state.streamSid,
    mark: { name },
  });
  if (audioTraceEnabled()) {
    logger.info('VOICE_AUDIO_TRACE mark_send', {
      trace: 'audio',
      bridge: 'voice-lab',
      event: 'twilio_mark_send',
      sessionId: state.sessionId,
      callSid: state.callSid,
      streamSid: state.streamSid,
      name,
      responseId: metadata.responseId,
      itemId: metadata.itemId,
      bytes: metadata.bytes,
      durationMs: metadata.durationMs,
      pendingMarks: state.pendingTwilioMarks.length,
      twilioTimestampMs: state.latestMediaTimestampMs,
    });
  }
}

function resetAssistantPlaybackState(state: BridgeState) {
  state.currentAssistantItemId = null;
  state.currentAssistantResponseId = null;
  state.currentAssistantAudioMs = 0;
  state.responseStartTimestampMs = null;
  state.pendingTwilioMarks = [];
  state.pendingTwilioMarkMetadata.clear();
  state.assistantAudioDone = false;
  state.pendingRealtimeSpeechStart = false;
}

function maybeTruncateAssistantAudio(state: BridgeState) {
  if (!state.currentAssistantItemId || !state.openAiSocket) {
    return;
  }
  const audioEndMs =
    state.responseStartTimestampMs !== null &&
    state.latestMediaTimestampMs >= state.responseStartTimestampMs
      ? state.latestMediaTimestampMs - state.responseStartTimestampMs
      : Math.max(0, Math.round(state.currentAssistantAudioMs));
  sendJson(state.openAiSocket, {
    type: 'conversation.item.truncate',
    item_id: state.currentAssistantItemId,
    content_index: 0,
    audio_end_ms: audioEndMs,
  });
  sendTwilioClear(state);
  resetAssistantPlaybackState(state);
}

async function handleToolCall(
  state: BridgeState,
  name: string,
  rawArguments: string,
  callId: string
) {
  const sessionId = state.sessionId;
  if (!sessionId) {
    return;
  }

  let parsedArgs: Record<string, unknown>;
  try {
    parsedArgs = rawArguments ? JSON.parse(rawArguments) : {};
  } catch {
    parsedArgs = {};
  }

  let result: Record<string, unknown>;
  if (name === 'lookup_lab_slots') {
    const args = normalizeLookupArgs(parsedArgs);
    const slots = buildDemoSlots(args);
    voiceLabStore.setPendingSlots(sessionId, slots);
    result = {
      scenario: VOICE_LAB_SCENARIO.id,
      slots,
      fasting_note:
        'Fast for 8 hours before the lab. Water and regular morning medications are fine unless the clinician said otherwise.',
    };
  } else if (name === 'book_lab_slot') {
    const args = normalizeBookArgs(parsedArgs);
    const slot = findPendingSlotMatch(voiceLabStore.getPendingSlots(sessionId), args);
    if (!slot) {
      result = {
        ok: false,
        message:
          'That slot is not available to book right now. Ask the caller to choose one of the offered appointment times again.',
      };
    } else {
      voiceLabStore.setBookedSlot(sessionId, slot.label);
      result = {
        ok: true,
        booked_slot: slot,
        confirmation_code: `LAB-${slot.slotId.replace('slot_', '').toUpperCase()}`,
      };
    }
  } else if (name === 'create_escalation') {
    const session = voiceLabStore.getSession(sessionId);
    if (!session?.patientId) {
      result = {
        ok: false,
        error: 'missing_patient',
        message: 'No selected patient is attached to this playground call.',
      };
    } else {
      const escalationResult = await processEscalationToolCall(
        session.patientId,
        undefined,
        JSON.stringify(parsedArgs),
        'Voice lab assistant escalation',
        { raisedBy: 'voice_lab' }
      );
      result = normalizeEscalationToolResult(escalationResult);
    }
  } else if (name === 'triage_escalation') {
    const session = voiceLabStore.getSession(sessionId);
    if (!session?.patientId) {
      result = {
        ok: false,
        error: 'missing_patient',
        message: 'No selected patient is attached to this playground call.',
      };
    } else {
      result = (await processTriageEscalationToolCall({
        patientId: session.patientId,
        functionArgs: JSON.stringify(parsedArgs),
        createEscalation: async (escalationArgs) =>
          processEscalationToolCall(
            session.patientId!,
            undefined,
            escalationArgs,
            `Voice lab triage escalation: ${escalationArgs.reason}`,
            { returnDetailed: true, raisedBy: 'voice_lab' }
          ),
      })) as Record<string, unknown>;
    }
  } else {
    result = {
      ok: false,
      message: `Unknown tool ${name}`,
    };
  }

  voiceLabStore.appendToolLog(sessionId, name, parsedArgs, result);
  sendJson(state.openAiSocket, {
    type: 'conversation.item.create',
    item: {
      type: 'function_call_output',
      call_id: callId,
      output: JSON.stringify(result),
    },
  });
  sendJson(state.openAiSocket, { type: 'response.create' });
}

function connectToOpenAI(state: BridgeState) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    logger.error('OPENAI_API_KEY is missing for voice lab calls');
    voiceLabStore.updateStatus(state.sessionId ?? '', 'failed', 'Missing OPENAI_API_KEY');
    state.twilioSocket.close();
    return;
  }

  const openAiSocket = new WebSocket(OPENAI_REALTIME_URL, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });

  state.openAiSocket = openAiSocket;

  openAiSocket.on('open', () => {
    logger.info('Voice lab OpenAI websocket opened', {
      sessionId: state.sessionId,
    });
    sendJson(openAiSocket, buildRealtimeSessionUpdateForSession(state.sessionId));
  });

  openAiSocket.on('message', (raw) => {
    let message: OpenAIMessage;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      logger.warn('Failed to parse OpenAI realtime message', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    switch (message.type) {
      case 'session.created':
      case 'session.updated':
        return;
      case 'input_audio_buffer.speech_started':
        state.pendingRealtimeSpeechStart = true;
        if (voiceLabStore.getSession(state.sessionId || '')?.interruptionMode !== 'realtime_confirmed') {
          maybeTruncateAssistantAudio(state);
        }
        return;
      case 'response.done': {
        const responseId =
          typeof message.response?.id === 'string' ? message.response.id : null;
        const status =
          typeof message.response?.status === 'string' ? message.response.status : null;
        if (
          status === 'cancelled' &&
          state.pendingRealtimeSpeechStart &&
          (!state.currentAssistantResponseId || !responseId || state.currentAssistantResponseId === responseId)
        ) {
          logger.info('Realtime confirmed assistant interruption during voice lab call', {
            sessionId: state.sessionId,
            responseId,
            statusDetails: message.response?.status_details,
          });
          maybeTruncateAssistantAudio(state);
          return;
        }
        if (responseId && state.currentAssistantResponseId === responseId) {
          resetAssistantPlaybackState(state);
        } else {
          state.pendingRealtimeSpeechStart = false;
        }
        return;
      }
      case 'conversation.item.input_audio_transcription.completed':
        if (state.sessionId && typeof message.transcript === 'string') {
          voiceLabStore.appendTranscript(state.sessionId, 'human', message.transcript);
        }
        return;
      case 'response.audio.delta':
      case 'response.output_audio.delta': {
        if (!state.streamSid || typeof message.delta !== 'string') {
          return;
        }
        if (typeof message.item_id === 'string') {
          state.currentAssistantItemId = message.item_id;
        }
        if (typeof message.response_id === 'string') {
          state.currentAssistantResponseId = message.response_id;
        }
        if (state.responseStartTimestampMs === null) {
          state.responseStartTimestampMs = state.latestMediaTimestampMs;
        }
        state.assistantAudioDone = false;
        const audioBytes = Buffer.from(message.delta, 'base64').byteLength;
        if (audioTraceEnabled()) {
          const nowMs = Date.now();
          logger.info('VOICE_AUDIO_TRACE openai_audio_delta', {
            trace: 'audio',
            bridge: 'voice-lab',
            event: 'openai_audio_delta',
            sessionId: state.sessionId,
            callSid: state.callSid,
            streamSid: state.streamSid,
            responseId:
              typeof message.response_id === 'string' ? message.response_id : undefined,
            itemId: typeof message.item_id === 'string' ? message.item_id : undefined,
            bytes: audioBytes,
            durationMs: Math.max(1, Math.round((audioBytes / 8000) * 1000)),
            wallGapMs: state.audioTraceLastOpenAiAudioDeltaAt
              ? nowMs - state.audioTraceLastOpenAiAudioDeltaAt
              : undefined,
            pendingMarks: state.pendingTwilioMarks.length,
            twilioTimestampMs: state.latestMediaTimestampMs,
          });
          state.audioTraceLastOpenAiAudioDeltaAt = nowMs;
        }
        state.currentAssistantAudioMs += audioBytes / 8;
        const sentAtMs = Date.now();
        const sendGapMs = state.audioTraceLastTwilioMediaSendAt
          ? sentAtMs - state.audioTraceLastTwilioMediaSendAt
          : undefined;
        sendJson(state.twilioSocket, {
          event: 'media',
          streamSid: state.streamSid,
          media: { payload: message.delta },
        });
        state.audioTraceLastTwilioMediaSendAt = sentAtMs;
        if (audioTraceEnabled()) {
          logger.info('VOICE_AUDIO_TRACE twilio_media_send', {
            trace: 'audio',
            bridge: 'voice-lab',
            event: 'twilio_media_send',
            sessionId: state.sessionId,
            callSid: state.callSid,
            streamSid: state.streamSid,
            responseId:
              typeof message.response_id === 'string' ? message.response_id : undefined,
            itemId: typeof message.item_id === 'string' ? message.item_id : undefined,
            bytes: audioBytes,
            durationMs: Math.max(1, Math.round((audioBytes / 8000) * 1000)),
            wallGapMs: sendGapMs,
            pendingMarksBeforeMark: state.pendingTwilioMarks.length,
            twilioTimestampMs: state.latestMediaTimestampMs,
          });
        }
        sendTwilioMark(state, {
          responseId: typeof message.response_id === 'string' ? message.response_id : undefined,
          itemId: typeof message.item_id === 'string' ? message.item_id : undefined,
          bytes: audioBytes,
          durationMs: Math.max(1, Math.round((audioBytes / 8000) * 1000)),
        });
        return;
      }
      case 'response.audio_transcript.done':
      case 'response.output_audio_transcript.done':
        if (state.sessionId && typeof message.transcript === 'string') {
          if (message.transcript !== state.lastAgentTranscript) {
            state.lastAgentTranscript = message.transcript;
            voiceLabStore.appendTranscript(state.sessionId, 'agent', message.transcript);
          }
        }
        return;
      case 'response.audio.done':
      case 'response.output_audio.done':
        state.assistantAudioDone = true;
        if (state.pendingTwilioMarks.length === 0 && !state.pendingRealtimeSpeechStart) {
          resetAssistantPlaybackState(state);
        }
        return;
      case 'response.function_call_arguments.done':
        if (
          typeof message.name === 'string' &&
          typeof message.call_id === 'string' &&
          typeof message.arguments === 'string'
        ) {
          void handleToolCall(state, message.name, message.arguments, message.call_id);
        }
        return;
      case 'error':
        const errorMessage =
          typeof message.error?.message === 'string'
            ? message.error.message
            : 'OpenAI realtime error';
        const errorCode =
          typeof message.error?.code === 'string' ? message.error.code : null;
        if (errorCode === 'response_cancel_not_active') {
          logger.warn('Ignoring benign OpenAI realtime cancel race during voice lab call', {
            error: message.error,
            sessionId: state.sessionId,
          });
          return;
        }
        logger.error('OpenAI realtime error during voice lab call', {
          error: message.error,
          errorMessage,
          errorCode,
          sessionId: state.sessionId,
        });
        if (state.sessionId) {
          voiceLabStore.updateStatus(state.sessionId, 'failed', errorMessage);
        }
        state.twilioSocket.close();
        openAiSocket.close();
        return;
      default:
        return;
    }
  });

  openAiSocket.on('close', (code, reasonBuffer) => {
    const reason = reasonBuffer.toString();
    logger.info('Voice lab OpenAI websocket closed', {
      code,
      reason,
      sessionId: state.sessionId,
    });
    state.openAiSocket = null;
  });

  openAiSocket.on('error', (error) => {
    logger.error('Voice lab OpenAI websocket error', error);
  });
}

export class VoiceLabRealtimeServer {
  private wsServer = new WebSocketServer({ noServer: true });

  constructor() {
    this.wsServer.on('connection', (socket, request) => {
      const sessionId = parseSessionId(request);
      const state: BridgeState = {
        twilioSocket: socket,
        openAiSocket: null,
        streamSid: null,
        callSid: null,
        sessionId,
        currentAssistantItemId: null,
        currentAssistantResponseId: null,
        currentAssistantAudioMs: 0,
        latestMediaTimestampMs: 0,
        responseStartTimestampMs: null,
        pendingTwilioMarks: [],
        pendingTwilioMarkMetadata: new Map(),
        assistantAudioDone: false,
        lastAgentTranscript: '',
        pendingRealtimeSpeechStart: false,
      };

      connectToOpenAI(state);

      socket.on('message', (raw) => {
        let message: TwilioInboundMessage;
        try {
          message = JSON.parse(raw.toString()) as TwilioInboundMessage;
        } catch {
          return;
        }

        if (message.event === 'start') {
          state.streamSid = message.start.streamSid;
          state.callSid = message.start.callSid;
          state.sessionId = state.sessionId ?? message.start.customParameters?.sessionId ?? null;
          if (state.sessionId) {
            voiceLabStore.setStreamSid(state.sessionId, state.streamSid);
          }
          return;
        }

        if (message.event === 'media') {
          const nextTimestamp =
            typeof message.media.timestamp === 'string'
              ? Number.parseInt(message.media.timestamp, 10)
              : Number.NaN;
          if (Number.isFinite(nextTimestamp)) {
            state.latestMediaTimestampMs = nextTimestamp;
          }
          if (audioTraceEnabled()) {
            const nowMs = Date.now();
            logger.info('VOICE_AUDIO_TRACE inbound_media', {
              trace: 'audio',
              bridge: 'voice-lab',
              event: 'twilio_inbound_media',
              sessionId: state.sessionId,
              callSid: state.callSid,
              streamSid: state.streamSid,
              payloadChars: message.media.payload.length,
              estimatedBytes: Buffer.from(message.media.payload, 'base64').byteLength,
              twilioTimestampMs: state.latestMediaTimestampMs,
              wallGapMs: state.audioTraceLastInboundMediaAt
                ? nowMs - state.audioTraceLastInboundMediaAt
                : undefined,
              openAiReady: state.openAiSocket?.readyState === WebSocket.OPEN,
            });
            state.audioTraceLastInboundMediaAt = nowMs;
          }
          sendJson(state.openAiSocket, {
            type: 'input_audio_buffer.append',
            audio: message.media.payload,
          });
          return;
        }

        if (message.event === 'mark') {
          const markName = message.mark?.name;
          const metadata = markName ? state.pendingTwilioMarkMetadata.get(markName) : undefined;
          if (state.pendingTwilioMarks.length > 0) {
            const ackedName = state.pendingTwilioMarks.shift();
            if (ackedName) {
              state.pendingTwilioMarkMetadata.delete(ackedName);
            }
          }
          if (audioTraceEnabled()) {
            logger.info('VOICE_AUDIO_TRACE mark_ack', {
              trace: 'audio',
              bridge: 'voice-lab',
              event: 'twilio_mark_ack',
              sessionId: state.sessionId,
              callSid: state.callSid,
              streamSid: state.streamSid,
              name: markName,
              responseId: metadata?.responseId,
              itemId: metadata?.itemId,
              bytes: metadata?.bytes,
              durationMs: metadata?.durationMs,
              markAckMs: metadata?.sentAtMs ? Date.now() - metadata.sentAtMs : undefined,
              pendingMarks: state.pendingTwilioMarks.length,
              twilioTimestampMs: state.latestMediaTimestampMs,
            });
          }
          if (
            state.assistantAudioDone &&
            state.pendingTwilioMarks.length === 0 &&
            !state.pendingRealtimeSpeechStart
          ) {
            resetAssistantPlaybackState(state);
          }
          return;
        }

        if (message.event === 'stop') {
          socket.close();
        }
      });

      socket.on('close', () => {
        state.openAiSocket?.close();
      });
    });
  }

  handleUpgrade(request: IncomingMessage, socket: any, head: Buffer) {
    this.wsServer.handleUpgrade(request, socket, head, (ws) => {
      this.wsServer.emit('connection', ws, request);
    });
  }
}
