import express from 'express';
import type { Request, Response } from 'express';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePhoneNumber } from '../../../../packages/common/src/phone';
import { optionalAuth } from '../middleware/auth';
import { publicApiRateLimit, twilioWebhookRateLimit } from '../middleware/rate-limit';
import {
  getPlaygroundVoiceRealtimeTools,
  getPlaygroundVoiceSystemPrompt,
  normalizePlaygroundVoiceAgentProfile,
  PLAYGROUND_SIMPLE_REALTIME_SYSTEM_PROMPT,
} from '../lib/playground-voice-profile';
import { VOICE_LAB_SCENARIO } from '../voice-lab/scenario';
import {
  voiceLabStore,
  type VoiceLabCallStatus,
  type VoiceLabInterruptionMode,
  type VoiceLabNoiseReduction,
} from '../voice-lab/store';
import {
  getVoiceLabBaseUrl,
  getVoiceLabWebSocketUrl,
  isPublicBaseUrl,
} from '../voice-lab/urls';

const logger = createLogger('voice-lab-routes');
const router = express.Router();
const OPENAI_SIP_ENDPOINT_HOST = 'sip.api.openai.com';

function normalizeVoiceLabInterruptionMode(value: unknown): VoiceLabInterruptionMode {
  return value === 'realtime_confirmed' ? 'realtime_confirmed' : 'speech_started';
}

function normalizeVoiceLabNoiseReduction(
  value: unknown,
  defaultValue: VoiceLabNoiseReduction = 'off'
): VoiceLabNoiseReduction {
  return value === 'near_field' || value === 'far_field' || value === 'off'
    ? value
    : defaultValue;
}
const OPENAI_SIP_WEBHOOK_PATH = '/api/voice-lab/openai/sip';

interface OpenAIRealtimeIncomingEvent {
  type?: string;
  data?: {
    call_id?: string;
    sip_headers?: Array<{ name?: string; value?: string }>;
  };
}

function getTwilioClient(): twilio.Twilio {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!accountSid || !authToken) {
    throw new Error('Missing Twilio credentials');
  }
  return twilio(accountSid, authToken);
}

function getTwilioFrom(): string {
  const from = process.env.TWILIO_PHONE_FROM?.trim();
  if (!from) {
    throw new Error('Missing TWILIO_PHONE_FROM');
  }
  return from;
}

function getOpenAiProjectId(): string | null {
  const projectId = process.env.OPENAI_PROJECT_ID?.trim();
  return projectId ? projectId : null;
}

function getOpenAiWebhookSecret(): string | null {
  const secret = process.env.OPENAI_WEBHOOK_SECRET?.trim();
  return secret ? secret : null;
}

function isOpenAiSipConfigured(): boolean {
  return Boolean(process.env.OPENAI_API_KEY && getOpenAiProjectId() && getOpenAiWebhookSecret());
}

function buildOpenAiSipUri(sessionId: string): string {
  const projectId = getOpenAiProjectId();
  if (!projectId) {
    throw new Error('Missing OPENAI_PROJECT_ID');
  }

  const query = new URLSearchParams({
    'X-Voice-Lab-Session-Id': sessionId,
    'X-Voice-Lab-Scenario': VOICE_LAB_SCENARIO.id,
  });

  return `sip:${projectId}@${OPENAI_SIP_ENDPOINT_HOST};transport=tls?${query.toString()}`;
}

function getSipHeaderValue(
  sipHeaders: Array<{ name?: string; value?: string }> | undefined,
  headerName: string
): string | null {
  const match = sipHeaders?.find(
    (header) => header.name?.trim().toLowerCase() === headerName.trim().toLowerCase()
  );
  const value = match?.value?.trim();
  return value ? value : null;
}

function parseOpenAiWebhookEvent(rawBody: string): OpenAIRealtimeIncomingEvent {
  try {
    return JSON.parse(rawBody) as OpenAIRealtimeIncomingEvent;
  } catch (error) {
    throw new Error('Invalid OpenAI webhook payload');
  }
}

async function acceptOpenAiSipCall(callId: string, instructions: string): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Missing OPENAI_API_KEY');
  }

  const response = await fetch(`https://api.openai.com/v1/realtime/calls/${callId}/accept`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      type: 'realtime',
      model: 'gpt-realtime-2',
      instructions,
      audio: {
        input: {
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
          voice: 'marin',
        },
      },
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenAI SIP accept failed (${response.status}): ${body || 'No response body'}`);
  }
}

async function rejectOpenAiSipCall(callId: string, statusCode = 603): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return;
  }

  const response = await fetch(`https://api.openai.com/v1/realtime/calls/${callId}/reject`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ status_code: statusCode }),
  });

  if (!response.ok) {
    logger.warn('Failed to reject OpenAI SIP call', {
      callId,
      status: response.status,
      body: await response.text(),
    });
  }
}

function openOpenAiSipSideband(callId: string, sessionId: string) {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Missing OPENAI_API_KEY');
  }

  const socket = new WebSocket(`wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });

  let lastAgentTranscript = '';

  socket.on('open', () => {
    logger.info('OpenAI SIP sideband websocket opened', {
      sessionId,
      callId,
    });
    socket.send(JSON.stringify({ type: 'response.create' }));
  });

  socket.on('message', (raw) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch (error) {
      logger.warn('Failed to parse OpenAI SIP sideband message', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    switch (message.type) {
      case 'conversation.item.input_audio_transcription.completed':
        if (typeof message.transcript === 'string') {
          voiceLabStore.appendTranscript(sessionId, 'human', message.transcript);
        }
        break;
      case 'response.audio_transcript.done':
      case 'response.output_audio_transcript.done':
        if (
          typeof message.transcript === 'string' &&
          message.transcript.trim() &&
          message.transcript !== lastAgentTranscript
        ) {
          lastAgentTranscript = message.transcript;
          voiceLabStore.appendTranscript(sessionId, 'agent', message.transcript);
        }
        break;
      case 'error': {
        const errorPayload = message.error as { message?: string; code?: string } | undefined;
        const errorMessage = errorPayload?.message || 'OpenAI SIP sideband error';
        logger.error('OpenAI SIP sideband error', {
          sessionId,
          callId,
          error: errorPayload,
        });
        voiceLabStore.updateStatus(sessionId, 'failed', errorMessage);
        break;
      }
      default:
        break;
    }
  });

  socket.on('close', (code, reasonBuffer) => {
    logger.info('OpenAI SIP sideband websocket closed', {
      sessionId,
      callId,
      code,
      reason: reasonBuffer.toString(),
    });
  });

  socket.on('error', (error) => {
    logger.error('OpenAI SIP sideband websocket error', error, {
      sessionId,
      callId,
    });
  });
}

function mapTwilioStatus(status: string | undefined): VoiceLabCallStatus {
  switch (status) {
    case 'queued':
    case 'ringing':
    case 'in-progress':
    case 'completed':
    case 'busy':
    case 'failed':
    case 'no-answer':
    case 'canceled':
      return status;
    case 'initiated':
      return 'initiated';
    case 'answered':
      return 'in-progress';
    default:
      return 'failed';
  }
}

router.get('/state', optionalAuth, publicApiRateLimit, (req: Request, res: Response) => {
  const baseUrl = getVoiceLabBaseUrl(req);
  const openAiConfigured = Boolean(process.env.OPENAI_API_KEY);
  const twilioConfigured = Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_FROM
  );

  res.json({
    scenario: VOICE_LAB_SCENARIO,
    readiness: {
      openAiConfigured,
      twilioConfigured,
      openAiSipConfigured: isOpenAiSipConfigured(),
      baseUrl,
      webSocketUrl: getVoiceLabWebSocketUrl(req),
      publiclyReachable: isPublicBaseUrl(baseUrl),
      recommendedCommand: 'npm run dev:call',
      fallbackCommand:
        'node node_modules/tsx/dist/cli.mjs scripts/dev-call-local.ts',
      sipWebhookUrl: `${baseUrl}${OPENAI_SIP_WEBHOOK_PATH}`,
    },
    calls: voiceLabStore.listRecent(12),
  });
});

router.get('/calls/:sessionId', optionalAuth, publicApiRateLimit, (req: Request, res: Response) => {
  const sessionId = typeof req.params.sessionId === 'string' ? req.params.sessionId : '';
  const call = voiceLabStore.getSummary(sessionId);
  if (!call) {
    res.status(404).json({ error: 'Voice lab call not found' });
    return;
  }

  res.json({ call });
});

router.post('/calls', optionalAuth, publicApiRateLimit, async (req: Request, res: Response) => {
  const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber : '';
  const profile =
    typeof req.body?.profile === 'string' ? req.body.profile.trim().toLowerCase() : 'scenario';
  const agentProfile = normalizePlaygroundVoiceAgentProfile(profile);
  const isSimplePlaygroundProfile = profile !== 'scenario' && agentProfile !== 'heather';
  const patientId =
    typeof req.body?.patientId === 'string' && req.body.patientId.trim()
      ? req.body.patientId.trim()
      : null;
  const requestedTransport =
    typeof req.body?.transport === 'string' ? req.body.transport.trim().toLowerCase() : 'media_stream';
  const transport =
    agentProfile === 'simple' && requestedTransport === 'sip' ? 'sip' : 'media_stream';
  const interruptionMode = normalizeVoiceLabInterruptionMode(req.body?.interruptionMode);
  const noiseReduction = normalizeVoiceLabNoiseReduction(
    req.body?.noiseReduction,
    isSimplePlaygroundProfile ? 'far_field' : 'off'
  );
  const normalizedPhone = normalizePhoneNumber(rawPhone);
  if (!normalizedPhone.ok) {
    res.status(400).json({ error: normalizedPhone.reason });
    return;
  }

  const baseUrl = getVoiceLabBaseUrl(req);
  if (!isPublicBaseUrl(baseUrl)) {
    res.status(400).json({
      error:
        'BASE_URL is still local-only. Start the stack with `npm run dev:call` so Twilio can reach your local dev server.',
    });
    return;
  }

  try {
    if (transport === 'sip' && !isOpenAiSipConfigured()) {
      res.status(400).json({
        error:
          'OpenAI SIP is not fully configured. Set OPENAI_PROJECT_ID and OPENAI_WEBHOOK_SECRET, point the project webhook at the voice-lab SIP endpoint, and try again.',
      });
      return;
    }

    const client = getTwilioClient();
    const from = getTwilioFrom();
    const session =
      isSimplePlaygroundProfile
        ? voiceLabStore.createSession(normalizedPhone.e164, {
            mode: 'simple_playground',
            prompt: getPlaygroundVoiceSystemPrompt(agentProfile) || PLAYGROUND_SIMPLE_REALTIME_SYSTEM_PROMPT,
            toolsEnabled: getPlaygroundVoiceRealtimeTools(agentProfile).length > 0,
            transport,
            agentProfile,
            patientId,
            interruptionMode,
            noiseReduction,
          })
        : voiceLabStore.createSession(normalizedPhone.e164, {
            mode: 'scenario',
            transport: 'media_stream',
          });
    const twimlUrl = `${baseUrl}/api/voice-lab/twiml?sessionId=${encodeURIComponent(session.id)}`;
    const statusUrl = `${baseUrl}/api/voice-lab/status`;

    const call = await client.calls.create({
      to: normalizedPhone.e164,
      from,
      url: twimlUrl,
      statusCallback: statusUrl,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      machineDetection: 'Enable',
      asyncAmd: 'true',
      asyncAmdStatusCallback: statusUrl,
      asyncAmdStatusCallbackMethod: 'POST',
    });

    voiceLabStore.setCallSid(session.id, call.sid);
    voiceLabStore.updateStatus(session.id, mapTwilioStatus(call.status));

    res.json({
      id: session.id,
      callSid: call.sid,
      status: call.status,
      mode: session.mode,
      transport: session.transport,
      interruptionMode: session.interruptionMode,
      noiseReduction: session.noiseReduction,
    });
  } catch (error) {
    logger.error('Failed to place voice lab call', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to place voice lab call',
    });
  }
});

const twimlHandler = (req: Request, res: Response) => {
  const sessionId =
    typeof req.query.sessionId === 'string'
      ? req.query.sessionId
      : typeof req.body.sessionId === 'string'
        ? req.body.sessionId
        : null;

  if (!sessionId || !voiceLabStore.getSession(sessionId)) {
    res.status(404).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
    return;
  }

  const session = voiceLabStore.getSession(sessionId);
  if (!session) {
    res.status(404).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
    return;
  }

  if (session.transport === 'sip') {
    const response = new twilio.twiml.VoiceResponse();
    const baseUrl = getVoiceLabBaseUrl(req);
    const encodedSessionId = encodeURIComponent(sessionId);
    const dial = response.dial({
      answerOnBridge: true,
      action: `${baseUrl}/api/voice-lab/dial-action?sessionId=${encodedSessionId}`,
      method: 'POST',
      timeout: 20,
    });
    dial.sip(
      {
        statusCallback: `${baseUrl}/api/voice-lab/sip-status?sessionId=${encodedSessionId}`,
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        statusCallbackMethod: 'POST',
      },
      buildOpenAiSipUri(sessionId)
    );
    res.type('text/xml').send(response.toString());
    return;
  }

  const wsUrl = `${getVoiceLabWebSocketUrl(req)}?sessionId=${encodeURIComponent(sessionId)}`;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${wsUrl}">
      <Parameter name="sessionId" value="${sessionId}" />
      <Parameter name="scenario" value="${VOICE_LAB_SCENARIO.id}" />
    </Stream>
  </Connect>
</Response>`;

  res.type('text/xml').send(twiml);
};

router.get('/twiml', twilioWebhookRateLimit, twimlHandler);
router.post('/twiml', twilioWebhookRateLimit, twimlHandler);

router.post('/status', twilioWebhookRateLimit, (req: Request, res: Response) => {
  const callSid = typeof req.body.CallSid === 'string' ? req.body.CallSid : null;
  if (!callSid) {
    res.sendStatus(200);
    return;
  }

  const rawStatus = typeof req.body.CallStatus === 'string' ? req.body.CallStatus : undefined;
  const status = rawStatus ? mapTwilioStatus(rawStatus) : null;
  const session = voiceLabStore.findByCallSid(callSid);
  logger.info('Voice lab Twilio status callback', {
    callSid,
    sessionId: session?.id ?? null,
    rawStatus,
    mappedStatus: status ?? 'ignored',
    callbackSource:
      typeof req.body.CallbackSource === 'string' ? req.body.CallbackSource : undefined,
    answeredBy: typeof req.body.AnsweredBy === 'string' ? req.body.AnsweredBy : undefined,
    sipResponseCode:
      typeof req.body.SipResponseCode === 'string' ? req.body.SipResponseCode : undefined,
    bodyKeys: Object.keys(req.body ?? {}).sort(),
  });
  if (session && status) {
    voiceLabStore.updateStatus(session.id, status);
  }
  res.sendStatus(200);
});

router.post('/sip-status', twilioWebhookRateLimit, (req: Request, res: Response) => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
  logger.info('Voice lab Twilio SIP child status callback', {
    sessionId,
    callSid: typeof req.body.CallSid === 'string' ? req.body.CallSid : undefined,
    parentCallSid:
      typeof req.body.ParentCallSid === 'string' ? req.body.ParentCallSid : undefined,
    sipCallId: typeof req.body.SipCallId === 'string' ? req.body.SipCallId : undefined,
    callStatus: typeof req.body.CallStatus === 'string' ? req.body.CallStatus : undefined,
    sipResponseCode:
      typeof req.body.SipResponseCode === 'string' ? req.body.SipResponseCode : undefined,
    bodyKeys: Object.keys(req.body ?? {}).sort(),
  });
  res.sendStatus(200);
});

router.post('/dial-action', twilioWebhookRateLimit, (req: Request, res: Response) => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
  logger.info('Voice lab Twilio Dial action callback', {
    sessionId,
    callSid: typeof req.body.CallSid === 'string' ? req.body.CallSid : undefined,
    dialCallSid: typeof req.body.DialCallSid === 'string' ? req.body.DialCallSid : undefined,
    dialCallStatus:
      typeof req.body.DialCallStatus === 'string' ? req.body.DialCallStatus : undefined,
    dialSipResponseCode:
      typeof req.body.DialSipResponseCode === 'string'
        ? req.body.DialSipResponseCode
        : undefined,
    bodyKeys: Object.keys(req.body ?? {}).sort(),
  });
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
});

router.post('/openai/sip', twilioWebhookRateLimit, async (req: Request, res: Response) => {
  let event: OpenAIRealtimeIncomingEvent | null = null;

  try {
    const rawBody =
      Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body ?? {});
    event = parseOpenAiWebhookEvent(rawBody);
  } catch (error) {
    logger.error('Failed to parse OpenAI SIP webhook', error);
    res.status(400).send('Invalid webhook payload');
    return;
  }

  if (event?.type !== 'realtime.call.incoming') {
    res.sendStatus(200);
    return;
  }

  const callId = event.data?.call_id?.trim();
  const sessionId = getSipHeaderValue(event.data?.sip_headers, 'x-voice-lab-session-id');

  if (!callId || !sessionId) {
    logger.warn('Rejecting OpenAI SIP webhook without required identifiers', {
      callId,
      sessionId,
      sipHeaders: event.data?.sip_headers,
    });
    if (callId) {
      await rejectOpenAiSipCall(callId);
    }
    res.sendStatus(200);
    return;
  }

  const session = voiceLabStore.getSession(sessionId);
  if (!session || session.transport !== 'sip') {
    logger.warn('Rejecting OpenAI SIP webhook for unknown or non-SIP session', {
      callId,
      sessionId,
    });
    await rejectOpenAiSipCall(callId);
    res.sendStatus(200);
    return;
  }

  try {
    await acceptOpenAiSipCall(callId, session.prompt || PLAYGROUND_SIMPLE_REALTIME_SYSTEM_PROMPT);
    voiceLabStore.setOpenAiCallId(sessionId, callId);
    voiceLabStore.updateStatus(sessionId, 'in-progress', null);
    openOpenAiSipSideband(callId, sessionId);
    res.sendStatus(200);
  } catch (error) {
    logger.error('Failed to accept OpenAI SIP call for voice lab session', error, {
      callId,
      sessionId,
    });
    voiceLabStore.updateStatus(
      sessionId,
      'failed',
      error instanceof Error ? error.message : 'Failed to accept OpenAI SIP call'
    );
    await rejectOpenAiSipCall(callId, 500);
    res.sendStatus(500);
  }
});

export default router;
