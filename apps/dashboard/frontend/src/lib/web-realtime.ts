/**
 * Web Realtime Client
 * Handles WebSocket connection for audio/text streaming
 * With HTTP fallback when WebSocket is unavailable
 */

import { getConfiguredApiBaseUrl, getWebRealtimeTargets } from './runtimeTargets';

export type MessageType =
  | 'audio'
  | 'text'
  | 'interrupt'
  | 'playback_complete'
  | 'start'
  | 'transcript'
  | 'text_delta'
  | 'text_done'
  | 'error'
  | 'system'
  | 'session_info'
  | 'tool_event'
  | 'conversation_ended';

export type PlaygroundVoiceAgentProfile =
  | 'heather'
  | 'simple'
  | 'simple_escalation_direct'
  | 'simple_model_direct'
  | 'simple_escalation_triage';

export interface WebClientMessage {
  type: MessageType;
  data?: string;
  text?: string;
  role?: 'user' | 'assistant';
  delta?: string;
  transcriptId?: string; // For session info
  sessionId?: string;
  patientId?: string;
  followups?: string[];
  messageId?: string;
  latencyMs?: number;
  mode?: 'text' | 'voice';
  reason?: string;
  responseId?: string;
  toolType?: 'escalation' | 'tool';
  status?: 'called' | 'completed' | 'error';
  callId?: string;
  name?: string;
  arguments?: unknown;
  result?: unknown;
  at?: string;
}

export interface WebRealtimeClientOptions {
  experience?: 'default' | 'patient-chat';
  agentProfile?: PlaygroundVoiceAgentProfile;
  autogreet?: boolean;
  fallbackApiNamespace?: 'playground' | 'chat';
  conversationId?: string;
  visitorId?: string;
  termsAcceptedAt?: string;
  termsVersion?: string;
  realtimeV2Override?: 'true' | 'false';
}

export type RealtimeLanguage = 'en' | 'es' | 'zh';

// Prefer an explicitly configured API base URL when available (helps local dev without a local API)
const resolveApiBaseUrl = (): string => {
  const envApi = getConfiguredApiBaseUrl();
  if (envApi) return envApi;

  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    return 'http://localhost:3000';
  }
  return getWebRealtimeTargets().apiPrimaryBase;
};

export class WebRealtimeClient {
  private ws: WebSocket | null = null;
  private sessionId: string;
  private patientId?: string;
  private language: RealtimeLanguage;
  private patientContext?: string;
  private protocol?: string;
  private url: string;
  private wsPrimaryBase: string;
  private wsSecondaryBase?: string;
  private apiPrimaryBase: string;
  private apiSecondaryBase?: string;
  private currentWsBase: string;
  private currentApiBase: string;
  private triedSecondaryWs = false;
  private onMessageCallbacks: ((msg: WebClientMessage) => void)[] = [];
  private onConnectCallbacks: (() => void)[] = [];
  private onDisconnectCallbacks: (() => void)[] = [];
  private isManualDisconnect = false;
  private hasConnectedOnce = false;
  private experience: 'default' | 'patient-chat';
  private agentProfile: PlaygroundVoiceAgentProfile;
  private autogreet: boolean;
  private fallbackApiNamespace: 'playground' | 'chat';
  private conversationId?: string;
  private visitorId?: string;
  private termsAcceptedAt?: string;
  private termsVersion?: string;
  private realtimeV2Override?: 'true' | 'false';

  // HTTP fallback state
  private useHttpFallback = false;
  private httpSessionId: string | null = null;
  private transcriptId: string | null = null;

  constructor(
    patientId?: string,
    language: RealtimeLanguage = 'en',
    patientContext?: string,
    protocol?: string,
    options: WebRealtimeClientOptions = {}
  ) {
    this.sessionId = this.createSessionId();
    this.patientId = patientId;
    this.language = language;
    this.patientContext = patientContext;
    this.protocol = protocol;
    this.experience = options.experience || 'default';
    this.agentProfile = options.agentProfile || 'heather';
    this.autogreet = options.autogreet ?? true;
    this.fallbackApiNamespace = options.fallbackApiNamespace || 'playground';
    this.conversationId = options.conversationId;
    this.visitorId = options.visitorId;
    this.termsAcceptedAt = options.termsAcceptedAt;
    this.termsVersion = options.termsVersion;
    this.realtimeV2Override = options.realtimeV2Override;

    const targets = getWebRealtimeTargets();
    this.wsPrimaryBase = targets.wsPrimaryBase;
    this.apiPrimaryBase = targets.apiPrimaryBase;
    this.wsSecondaryBase = targets.wsSecondaryBase;
    this.apiSecondaryBase = targets.apiSecondaryBase;

    this.currentWsBase = this.wsPrimaryBase;
    this.currentApiBase = this.apiPrimaryBase;

    this.url = this.buildWsUrl(this.currentWsBase, language);
  }

  private createSessionId() {
    return crypto.randomUUID();
  }

  private refreshSessionForFallback(reason: string) {
    this.sessionId = this.createSessionId();
    this.transcriptId = null;
    this.httpSessionId = null;
    this.url = this.buildWsUrl(this.currentWsBase, this.language);

    console.warn('[WebRealtime] Generated fresh fallback session ID', {
      reason,
      sessionId: this.sessionId,
      wsBase: this.currentWsBase,
    });
  }

  private getConnectionTimeoutMs() {
    const configuredTimeout = Number((import.meta as any)?.env?.VITE_WS_CONNECT_TIMEOUT_MS);
    if (Number.isFinite(configuredTimeout) && configuredTimeout > 0) {
      return configuredTimeout;
    }

    // In localhost dev, fail over to Railway quickly instead of sitting on a dead local socket.
    if (this.wsSecondaryBase) {
      return 700;
    }

    return 2500;
  }

  private buildWsUrl(base: string, language: RealtimeLanguage) {
    const hasProtocol = base.startsWith('ws://') || base.startsWith('wss://');
    const baseUrl = hasProtocol ? base : base.replace(/^http/, 'ws').replace(/^https/, 'wss');

    const params = new URLSearchParams({
      sessionId: this.sessionId,
      language,
    });

    if (this.patientId) {
      params.set('patientId', this.patientId);
    }

    if (this.patientContext) {
      params.set('patientContext', this.patientContext);
    }

    if (this.protocol) {
      params.set('protocol', this.protocol);
    }

    if (this.conversationId) {
      params.set('conversationId', this.conversationId);
    }

    if (this.visitorId) {
      params.set('visitorId', this.visitorId);
    }

    if (this.termsAcceptedAt) {
      params.set('termsAcceptedAt', this.termsAcceptedAt);
    }

    if (this.termsVersion) {
      params.set('termsVersion', this.termsVersion);
    }

    if (this.experience !== 'default') {
      params.set('experience', this.experience);
    }

    if (this.agentProfile !== 'heather') {
      params.set('agentProfile', this.agentProfile);
    }

    if (!this.autogreet) {
      params.set('autogreet', 'false');
    }

    if (this.realtimeV2Override) {
      params.set('realtimeV2', this.realtimeV2Override);
    }

    try {
      const token = localStorage.getItem('authToken');
      if (token) {
        params.set('token', token);
      }
    } catch {
      // ignore localStorage errors
    }

    return `${baseUrl}/ws/web-client?${params.toString()}`;
  }

  connect() {
    this.isManualDisconnect = false;

    if (this.useHttpFallback) {
      // Already using HTTP fallback
      this.connectViaHttp();
      return;
    }

    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    console.log('[WebRealtime] Connecting to WebSocket URL:', this.url);

    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const connectionTimeoutMs = this.getConnectionTimeoutMs();

      // Set a connection timeout
      const connectionTimeout = setTimeout(() => {
        if (this.ws === ws && ws.readyState !== WebSocket.OPEN) {
          console.warn('[WebRealtime] WebSocket connection timeout', {
            timeoutMs: connectionTimeoutMs,
            url: this.url,
          });
          ws.close();
          this.trySecondaryWsOrHttp();
        }
      }, connectionTimeoutMs);

      ws.onopen = () => {
        if (this.ws !== ws) {
          ws.close();
          return;
        }
        clearTimeout(connectionTimeout);
        console.log('[WebRealtime] Connected to Web Realtime Server via WebSocket');
        this.hasConnectedOnce = true;
        this.onConnectCallbacks.forEach((cb) => cb());
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) {
          return;
        }
        try {
          const msg = JSON.parse(event.data) as WebClientMessage;

          // Handle session_info to extract transcriptId
          if (msg.type === 'session_info' && msg.transcriptId) {
            this.transcriptId = msg.transcriptId;
            console.log('[WebRealtime] Received session info, transcriptId:', this.transcriptId);
          }

          this.onMessageCallbacks.forEach((cb) => cb(msg));
        } catch (e) {
          console.error('[WebRealtime] Failed to parse message', e);
        }
      };

      ws.onclose = (event) => {
        if (this.ws !== ws) {
          return;
        }
        clearTimeout(connectionTimeout);
        console.log(
          '[WebRealtime] Disconnected from Web Realtime Server',
          event.code,
          event.reason
        );

        // If this was an intentional client-side disconnect, just notify and exit
        if (this.isManualDisconnect) {
          this.isManualDisconnect = false;
          this.onDisconnectCallbacks.forEach((cb) => cb());
          this.ws = null;
          return;
        }

        // For any unintentional or abnormal close, attempt fallback (secondary WS or HTTP)
        if (!this.useHttpFallback) {
          console.warn(
            '[WebRealtime] WebSocket closed unexpectedly, attempting fallback',
            { code: event.code, reason: event.reason }
          );
          this.trySecondaryWsOrHttp();
          return;
        }

        this.onDisconnectCallbacks.forEach((cb) => cb());
        this.ws = null;
      };

      ws.onerror = (error) => {
        if (this.ws !== ws) {
          return;
        }
        clearTimeout(connectionTimeout);
        console.error('[WebRealtime] WebSocket error:', error);
        // Error will be followed by close, which will trigger fallback if needed
      };
    } catch (error) {
      console.error('[WebRealtime] Failed to create WebSocket:', error);
      this.trySecondaryWsOrHttp();
    }
  }

  private trySecondaryWsOrHttp() {
    // If we have a secondary WebSocket base (e.g., Railway) and haven't tried it yet, try that first
    if (this.wsSecondaryBase && !this.triedSecondaryWs) {
      this.triedSecondaryWs = true;
      this.currentWsBase = this.wsSecondaryBase;
      this.currentApiBase = this.apiSecondaryBase || this.apiPrimaryBase;
      // Local and Railway dev backends can point at the same database, so reusing the
      // same UUID across fallback attempts can collide on streaming_sessions.id.
      this.refreshSessionForFallback('switching to secondary websocket backend');
      console.warn('[WebRealtime] Switching to secondary WebSocket base:', this.currentWsBase);
      this.connect();
      return;
    }

    this.switchToHttpFallback();
  }

  private switchToHttpFallback() {
    console.log('[WebRealtime] Switching to HTTP fallback mode');
    this.useHttpFallback = true;
    this.ws = null;
    this.connectViaHttp();
  }

  private async connectViaHttp() {
    console.log('[WebRealtime] Connecting via HTTP fallback...');

    try {
      const apiBase = this.currentApiBase || resolveApiBaseUrl();
      const token = localStorage.getItem('authToken');

      const response = await fetch(`${apiBase}/api/${this.fallbackApiNamespace}/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          patientId: this.patientId,
          language: this.language,
          patientContext: this.patientContext,
          protocol: this.protocol,
          agentProfile: this.agentProfile,
          conversationId: this.conversationId,
          visitorId: this.visitorId,
          termsAcceptedAt: this.termsAcceptedAt,
          termsVersion: this.termsVersion,
          realtimeV2: this.realtimeV2Override,
        }),
      });

      if (!response.ok) {
        throw await this.buildHttpError(response, 'Failed to create session');
      }

      const data = await this.parseJsonResponse(response, 'Create session');
      this.httpSessionId = data.sessionId;
      this.transcriptId = data.transcriptId || null;

      console.log('[WebRealtime] HTTP session created:', this.httpSessionId, 'transcriptId:', this.transcriptId);

      // Notify connected
      this.onConnectCallbacks.forEach((cb) => cb());

      // Send the initial greeting message
      if (data.greeting) {
        this.onMessageCallbacks.forEach((cb) =>
          cb({
            type: 'text_done',
            text: data.greeting,
            role: 'assistant',
          })
        );
      }
    } catch (error) {
      console.error('[WebRealtime] Failed to connect via HTTP:', error);
      this.onMessageCallbacks.forEach((cb) =>
        cb({
          type: 'error',
          text:
            error instanceof Error
              ? error.message
              : 'Failed to connect to server. Please try again.',
        })
      );
      this.onDisconnectCallbacks.forEach((cb) => cb());
    }
  }

  disconnect() {
    this.isManualDisconnect = true;

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    // End HTTP session if active
    if (this.httpSessionId) {
      const apiBase = this.currentApiBase || resolveApiBaseUrl();
      const token = localStorage.getItem('authToken');

      fetch(`${apiBase}/api/${this.fallbackApiNamespace}/session/${this.httpSessionId}`, {
        method: 'DELETE',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      }).catch((err) => {
        console.warn('[WebRealtime] Failed to end HTTP session:', err);
      });

      this.httpSessionId = null;
    }

    this.useHttpFallback = false;
  }

  sendAudio(base64Audio: string) {
    if (this.useHttpFallback) {
      // Audio not supported in HTTP fallback mode
      console.warn('[WebRealtime] Audio not supported in HTTP fallback mode');
      return;
    }

    this.send({
      type: 'audio',
      data: base64Audio,
    });
  }

  sendText(text: string) {
    if (this.useHttpFallback) {
      this.sendTextViaHttp(text);
      return;
    }

    this.send({
      type: 'text',
      data: text,
    });
  }

  requestAssistantTurn() {
    if (this.useHttpFallback) {
      return;
    }

    this.send({
      type: 'start',
    });
  }

  private async sendTextViaHttp(text: string) {
    if (!this.httpSessionId) {
      console.error('[WebRealtime] No HTTP session active');
      return;
    }

    try {
      const apiBase = this.currentApiBase || resolveApiBaseUrl();
      const token = localStorage.getItem('authToken');

      // Send message
      const response = await fetch(`${apiBase}/api/${this.fallbackApiNamespace}/message`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          sessionId: this.httpSessionId,
          message: text,
        }),
      });

      if (!response.ok) {
        throw await this.buildHttpError(response, 'Failed to send message');
      }

      const data = await this.parseJsonResponse(response, 'Send message');

      // Emit the response as a message
      if (data.response) {
        this.onMessageCallbacks.forEach((cb) =>
          cb({
            type: 'text_done',
            text: data.response,
            role: 'assistant',
            transcriptId: data.transcriptId,
            followups: data.followups,
            messageId: data.messageId,
            latencyMs: data.latencyMs,
            mode: data.mode,
          })
        );
      }
    } catch (error) {
      console.error('[WebRealtime] Failed to send text via HTTP:', error);
      this.onMessageCallbacks.forEach((cb) =>
        cb({
          type: 'error',
          text:
            error instanceof Error
              ? error.message
              : 'Failed to send message. Please try again.',
        })
      );
    }
  }

  interrupt() {
    if (this.useHttpFallback) {
      // Interrupt not supported in HTTP fallback mode
      return;
    }
    this.send({ type: 'interrupt' });
  }

  notifyPlaybackComplete(responseId?: string) {
    if (this.useHttpFallback) {
      return;
    }

    this.send({
      type: 'playback_complete',
      responseId,
    });
  }

  private send(msg: WebClientMessage) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  onMessage(callback: (msg: WebClientMessage) => void) {
    this.onMessageCallbacks.push(callback);
  }

  onConnect(callback: () => void) {
    this.onConnectCallbacks.push(callback);
  }

  onDisconnect(callback: () => void) {
    this.onDisconnectCallbacks.push(callback);
  }

  private async parseJsonResponse(response: Response, context: string) {
    const contentType = response.headers.get('content-type') || '';
    const bodyText = await response.text();

    if (!contentType.includes('application/json')) {
      throw new Error(
        `${context}: Expected JSON but got "${contentType || 'unknown'}" (status ${response.status
        }). Body preview: ${bodyText.slice(0, 200)}`
      );
    }

    try {
      return JSON.parse(bodyText);
    } catch (err) {
      throw new Error(
        `${context}: Failed to parse JSON (status ${response.status}): ${(err as Error).message
        }. Body preview: ${bodyText.slice(0, 200)}`
      );
    }
  }

  private async buildHttpError(response: Response, context: string) {
    const contentType = response.headers.get('content-type') || '';
    const bodyText = await response.text();
    let detail = bodyText.slice(0, 200);

    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(bodyText) as { error?: string; message?: string };
        detail = parsed.error || parsed.message || detail;
      } catch {
        // Ignore JSON parse errors and fall back to the raw response preview.
      }
    }

    const trimmedDetail = detail.trim();
    return new Error(
      `${context} (HTTP ${response.status})${trimmedDetail ? `: ${trimmedDetail}` : ''}`
    );
  }

  isUsingFallback(): boolean {
    return this.useHttpFallback;
  }

  getTranscriptId(): string | null {
    return this.transcriptId;
  }

  getSessionId(): string {
    // Return HTTP session ID if using fallback, otherwise WebSocket session ID
    return this.httpSessionId || this.sessionId;
  }
}

// Audio Utils for converting Float32 to Int16/Base64
export function floatTo16BitPCM(input: Float32Array) {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    output[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return output;
}

export function arrayBufferToBase64(buffer: ArrayBuffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = window.atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  // new Uint8Array(len) always allocates a plain ArrayBuffer (never Shared).
  return bytes.buffer as ArrayBuffer;
}
