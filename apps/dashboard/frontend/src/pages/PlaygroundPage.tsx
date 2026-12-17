import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { WebRealtimeClient, floatTo16BitPCM, arrayBufferToBase64, type WebClientMessage } from '../lib/web-realtime';
import { PcmStreamPlayer } from '../lib/pcm-stream-player';
import {
  api,
  getPlaygroundCallReadiness,
  getPlaygroundTranscript,
  getPlaygroundVoiceLabCall,
  initiatePlaygroundCall,
  type Patient,
  type PlaygroundVoiceInterruptionMode,
  type PlaygroundVoiceAgentProfile,
  type PlaygroundVoiceLabCall,
  type PlaygroundVoiceLabToolLog,
  type PlaygroundVoiceLabTranscriptTurn,
  type PlaygroundVoiceNoiseReduction,
  type TranscriptMessage
} from '../api';
import {
  PaperAirplaneIcon,
  PaperClipIcon,
  MicrophoneIcon,
  Bars3Icon,
  HeartIcon,
} from '@heroicons/react/24/outline';
import { AlertTriangle, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import PatientSummaryModal from '../components/PatientSummaryModal';
import { features } from '../config/features';
import { dashboardWS } from '../lib/dashboard-websocket';

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
  }
}

interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  timestamp: number;
  audioData?: string;
}

interface PendingAssistantPlayback {
  text: string;
  responseId?: string;
}

interface PlaygroundToolEvent {
  id: string;
  status: 'called' | 'completed' | 'error';
  callId?: string;
  name?: string;
  arguments?: unknown;
  result?: unknown;
  at: string;
  toolType: 'escalation' | 'tool';
}

interface NotificationLogItem {
  id: string;
  label: string;
  detail?: string;
  at?: string;
  tone?: 'info' | 'success' | 'warning' | 'error';
}

const playgroundProfileLabels: Record<PlaygroundVoiceAgentProfile, string> = {
  heather: 'Default Heather',
  simple: 'Simple Realtime 2.0',
  simple_escalation_direct: 'Direct Escalation Tool',
  simple_model_direct: 'Model-Owned Direct Tools',
  simple_escalation_triage: 'Guided Triage Tool',
};

const playgroundProfileDescriptions: Record<PlaygroundVoiceAgentProfile, string> = {
  heather: 'Staged Heather workflow',
  simple: 'Raw model session, no Heather turn manager',
  simple_escalation_direct: 'Heather calls create_escalation directly',
  simple_model_direct: 'Heather owns escalation follow-up and lightweight tools',
  simple_escalation_triage: 'Heather calls triage_escalation for guided severity',
};

const escalationProfileOptions: Array<{
  value: PlaygroundVoiceAgentProfile;
  title: string;
  description: string;
}> = [
  {
    value: 'heather',
    title: 'Default Heather',
    description: 'Staged Heather flow with adaptive prompts and tools.',
  },
  {
    value: 'simple',
    title: 'Simple Realtime 2.0',
    description: 'Raw gpt-realtime-2 session with the simple system prompt only.',
  },
  {
    value: 'simple_escalation_direct',
    title: 'Direct Escalation Tool',
    description: 'Realtime 2.0 prompt plus create_escalation, no listener.',
  },
  {
    value: 'simple_model_direct',
    title: 'Model-Owned Direct Tools',
    description: 'Realtime 2.0 prompt plus direct escalation guidance and lightweight tools.',
  },
  {
    value: 'simple_escalation_triage',
    title: 'Guided Triage Tool',
    description: 'Realtime 2.0 prompt plus triage_escalation, no listener.',
  },
];

const isEscalationPlaygroundProfile = (profile: PlaygroundVoiceAgentProfile) =>
  profile === 'simple_escalation_direct' ||
  profile === 'simple_model_direct' ||
  profile === 'simple_escalation_triage';

const isRealtimePlaygroundPhoneProfile = (profile: PlaygroundVoiceAgentProfile) =>
  profile !== 'heather';

const interruptionModeOptions: Array<{
  value: PlaygroundVoiceInterruptionMode;
  label: string;
  description: string;
}> = [
  {
    value: 'realtime_confirmed',
    label: 'Realtime',
    description: 'Clear Twilio only after Realtime confirms an interrupted response.',
  },
  {
    value: 'speech_started',
    label: 'Speech Start',
    description: 'Legacy behavior: clear immediately on VAD speech start.',
  },
];

const noiseReductionOptions: Array<{
  value: PlaygroundVoiceNoiseReduction;
  label: string;
}> = [
  { value: 'off', label: 'Off' },
  { value: 'far_field', label: 'Far' },
  { value: 'near_field', label: 'Near' },
];

const formatToolPayload = (payload: unknown) => {
  if (payload == null) {
    return 'None';
  }
  if (typeof payload === 'string') {
    return payload;
  }
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
};

const escalationToolNameSet = new Set(['create_escalation', 'triage_escalation']);

const isEscalationToolName = (name?: string) =>
  Boolean(name && escalationToolNameSet.has(name));

const formatClock = (value?: string | number | Date) => {
  if (!value) return '';
  return new Date(value).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
};

const formatSessionStatus = (value?: string | null) =>
  value ? value.replace(/[-_]/g, ' ') : 'unknown';

const toolLogToEvent = (
  log: PlaygroundVoiceLabToolLog,
  toolType: 'escalation' | 'tool'
): PlaygroundToolEvent => ({
  id: log.id,
  status: 'completed',
  callId: log.id,
  name: log.name,
  arguments: log.arguments,
  result: log.result,
  at: log.at,
  toolType,
});

// Shared look for the radio-style option cards on the session-start card:
// selected = single Sky outline + pale Sky fill.
const optionCardClass = (selected: boolean) =>
  `flex min-w-0 flex-col items-start justify-start rounded-xl border px-4 py-3 text-left transition-colors ${selected
    ? 'border-[var(--cc-sky-deep)] bg-[var(--cc-sky-bg)] ring-1 ring-[var(--cc-sky-deep)]'
    : 'border-[var(--cc-line-strong)] bg-white hover:border-[var(--cc-sky-deep)]'
  }`;
const OPTION_TITLE = 'text-sm font-semibold text-[var(--cc-slate)]';
const OPTION_DESC = 'mt-1 break-words text-[13px] leading-snug text-[var(--cc-ink-soft)]';
const FIELD_LABEL = 'mb-2 block text-sm font-semibold text-[var(--cc-slate)]';
const FIELD_INPUT =
  'w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-4 py-3 text-[15px] text-[var(--cc-slate)] transition-colors';
// The shell renders at zoom 0.8 under a 64px TopBar (SubNav is hidden here), so
// the workspace must be (100dvh - 64px) / 0.8 tall to reach the viewport bottom.
const PAGE_FRAME = 'flex h-[calc((100dvh-64px)/0.8)] flex-col';

export default function PlaygroundPage() {
  const { t, language } = useI18n();
  const [mode, setMode] = useState<'voice' | 'text'>('voice');
  const [interactionMode, setInteractionMode] = useState<'browser' | 'phone'>('browser');
  const [agentProfile, setAgentProfile] = useState<PlaygroundVoiceAgentProfile>('heather');
  const [phoneTransport, setPhoneTransport] = useState<'media_stream' | 'sip'>('media_stream');
  const [interruptionMode, setInterruptionMode] =
    useState<PlaygroundVoiceInterruptionMode>('realtime_confirmed');
  const [noiseReduction, setNoiseReduction] =
    useState<PlaygroundVoiceNoiseReduction>('far_field');
  const [isConnected, setIsConnected] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputText, setInputText] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [usingHttpFallback, setUsingHttpFallback] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(!!localStorage.getItem('authToken'));
  const [isGenerating, setIsGenerating] = useState(false);
  const [isLaunchingCall, setIsLaunchingCall] = useState(false);
  const [callLaunchInfo, setCallLaunchInfo] = useState<{
    sessionId?: string;
    callSid: string;
    status: string;
    phoneNumber: string;
    agentProfile: PlaygroundVoiceAgentProfile;
    transport: 'media_stream' | 'sip';
    interruptionMode?: PlaygroundVoiceInterruptionMode;
    noiseReduction?: PlaygroundVoiceNoiseReduction;
  } | null>(null);
  const [activeVoiceLabCall, setActiveVoiceLabCall] = useState<PlaygroundVoiceLabCall | null>(null);
  const [toolEvents, setToolEvents] = useState<PlaygroundToolEvent[]>([]);
  const [callReadiness, setCallReadiness] = useState<{
    openAiConfigured: boolean;
    twilioConfigured: boolean;
    openAiSipConfigured: boolean;
    baseUrl: string;
    webSocketUrl: string;
    publiclyReachable: boolean;
    recommendedCommand: string;
    fallbackCommand?: string;
    sipWebhookUrl: string;
  } | null>(null);

  // Patient selection
  const [patients, setPatients] = useState<Patient[]>([]);
  const [selectedPatientId, setSelectedPatientId] = useState<string>('');
  const [selectedPatient, setSelectedPatient] = useState<Patient | null>(null);
  const [isLoadingPatients, setIsLoadingPatients] = useState(true);
  const [showSummaryModal, setShowSummaryModal] = useState(false);
  const [showPatientSelector, setShowPatientSelector] = useState(false);
  const [transcriptId, setTranscriptId] = useState<string | null>(null);

  // Mic recording state
  const [isRecording, setIsRecording] = useState(false);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);

  const clientRef = useRef<WebRealtimeClient | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const pcmPlayerRef = useRef<PcmStreamPlayer | null>(null);
  const pendingAssistantPlaybackRef = useRef<PendingAssistantPlayback | null>(null);
  const assistantSpeakingRef = useRef(false);
  const interruptedResponseIdsRef = useRef<Set<string>>(new Set());
  const suppressPendingAssistantFlushRef = useRef(false);
  const activeAssistantResponseIdRef = useRef<string | null>(null);
  const interruptRequestedRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const modeRef = useRef<'voice' | 'text'>(mode);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    if (interactionMode !== 'phone' || !isAuthenticated) {
      return;
    }

    let cancelled = false;
    getPlaygroundCallReadiness()
      .then((data) => {
        if (!cancelled) {
          setCallReadiness(data.readiness);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCallReadiness(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [interactionMode, isAuthenticated]);

  const selectablePatients = patients;
  const effectivePhoneTransport =
    agentProfile === 'simple' ? phoneTransport : 'media_stream';
  const signedInUser = (() => {
    try {
      const rawUser = localStorage.getItem('user');
      if (!rawUser) return null;
      return JSON.parse(rawUser) as { name?: string; email?: string };
    } catch {
      return null;
    }
  })();
  const initiatedBy =
    signedInUser?.name?.trim() || signedInUser?.email?.trim() || 'Playground user';
  const hasActiveSession = isConnected || Boolean(callLaunchInfo);
  const isPhoneSession = Boolean(callLaunchInfo);

  const liveTranscriptTurns = useMemo<PlaygroundVoiceLabTranscriptTurn[]>(() => {
    if (activeVoiceLabCall) {
      return activeVoiceLabCall.transcript;
    }

    return messages.map((message) => ({
      id: message.id,
      speaker:
        message.role === 'assistant'
          ? 'agent'
          : message.role === 'user'
            ? 'human'
            : 'system',
      text: message.text,
      at: new Date(message.timestamp).toISOString(),
    }));
  }, [activeVoiceLabCall, messages]);

  const escalationEvents = useMemo<PlaygroundToolEvent[]>(() => {
    if (activeVoiceLabCall) {
      return activeVoiceLabCall.toolLogs
        .filter((log) => isEscalationToolName(log.name))
        .map((log) => toolLogToEvent(log, 'escalation'))
        .reverse();
    }

    return toolEvents.filter((event) => event.toolType === 'escalation');
  }, [activeVoiceLabCall, toolEvents]);

  const otherToolEvents = useMemo<PlaygroundToolEvent[]>(() => {
    if (activeVoiceLabCall) {
      return activeVoiceLabCall.toolLogs
        .filter((log) => !isEscalationToolName(log.name))
        .map((log) => toolLogToEvent(log, 'tool'))
        .reverse();
    }

    return toolEvents.filter((event) => event.toolType !== 'escalation');
  }, [activeVoiceLabCall, toolEvents]);

  const notificationLogItems = useMemo<NotificationLogItem[]>(() => {
    const items: NotificationLogItem[] = [];

    if (callLaunchInfo) {
      items.push({
        id: 'call-status',
        label: `Call ${formatSessionStatus(activeVoiceLabCall?.status || callLaunchInfo.status)}`,
        detail: `Using ${playgroundProfileLabels[callLaunchInfo.agentProfile]} via ${
          callLaunchInfo.transport === 'sip' ? 'OpenAI SIP' : 'Twilio Media Stream'
        }`,
        at: activeVoiceLabCall?.updatedAt,
        tone:
          activeVoiceLabCall?.status === 'failed' || activeVoiceLabCall?.status === 'no-answer'
            ? 'error'
            : activeVoiceLabCall?.status === 'completed'
              ? 'success'
              : 'info',
      });
      items.push({
        id: 'call-sid',
        label: 'Call SID',
        detail: callLaunchInfo.callSid,
        tone: 'info',
      });
      if (activeVoiceLabCall?.openAiCallId) {
        items.push({
          id: 'openai-call-id',
          label: 'OpenAI call attached',
          detail: activeVoiceLabCall.openAiCallId,
          tone: 'success',
        });
      }
      if (activeVoiceLabCall?.streamSid) {
        items.push({
          id: 'stream-sid',
          label: 'Media stream connected',
          detail: activeVoiceLabCall.streamSid,
          tone: 'success',
        });
      }
      if (activeVoiceLabCall?.error) {
        items.push({
          id: 'call-error',
          label: 'Call error',
          detail: activeVoiceLabCall.error,
          tone: 'error',
        });
      }
    } else {
      items.push({
        id: 'browser-session',
        label: isConnected ? 'Browser session connected' : 'Browser session idle',
        detail: `${playgroundProfileLabels[agentProfile]} - ${mode} mode`,
        tone: isConnected ? 'success' : 'info',
      });
      if (transcriptId) {
        items.push({
          id: 'transcript-id',
          label: 'Transcript attached',
          detail: transcriptId,
          tone: 'success',
        });
      }
      if (usingHttpFallback) {
        items.push({
          id: 'http-fallback',
          label: 'HTTP fallback active',
          detail: 'Voice streaming is unavailable in fallback mode.',
          tone: 'warning',
        });
      }
    }

    if (error) {
      items.unshift({
        id: 'active-error',
        label: 'Playground error',
        detail: error,
        tone: 'error',
      });
    }

    const systemTurns = liveTranscriptTurns
      .filter((turn) => turn.speaker === 'system')
      .slice(-4)
      .reverse()
      .map((turn) => ({
        id: `system-${turn.id}`,
        label: 'System event',
        detail: turn.text,
        at: turn.at,
        tone: 'info' as const,
      }));

    return [...systemTurns, ...items].slice(0, 12);
  }, [
    activeVoiceLabCall,
    agentProfile,
    callLaunchInfo,
    error,
    isConnected,
    liveTranscriptTurns,
    mode,
    transcriptId,
    usingHttpFallback,
  ]);

  // Fetch patients on mount
  useEffect(() => {
    const loadPatients = async () => {
      try {
        const data = await api.getPatients();
        setPatients(data);
        setSelectedPatientId(data[0]?.id ?? '');
      } catch (err) {
        console.error('Failed to load patients:', err);
        setPatients([]);
      } finally {
        setIsLoadingPatients(false);
      }
    };
    loadPatients();
  }, []);

  // Keep auth state in sync with localStorage changes (login/logout in other tabs)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'authToken') {
        setIsAuthenticated(!!localStorage.getItem('authToken'));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Update selected patient object when ID changes
  useEffect(() => {
    if (selectedPatientId) {
      const patient = patients.find(p => p.id === selectedPatientId);
      setSelectedPatient(patient || null);
    } else {
      setSelectedPatient(null);
    }
  }, [selectedPatientId, patients]);

  useEffect(() => {
    if (agentProfile !== 'simple') {
      setPhoneTransport('media_stream');
    }
  }, [agentProfile]);

  const refreshPatients = async () => {
    try {
      const data = await api.getPatients();
      setPatients(data);
      // Keep selection valid
      if (selectedPatientId && !data.some((p) => p.id === selectedPatientId)) {
        setSelectedPatientId(data[0]?.id ?? '');
      }
    } catch (err) {
      console.error('Failed to refresh patients:', err);
    }
  };

  const syncMessagesFromTranscript = useCallback((transcriptMessages: TranscriptMessage[]) => {
    setMessages((previous) => transcriptMessages
      .filter((entry) => entry.role === 'user' || entry.role === 'assistant' || entry.role === 'system')
      .map((entry, index) => {
        const previousMatch = previous[index];
        const isSameTurn =
          previousMatch?.role === entry.role &&
          previousMatch?.text === entry.content;

        return {
          id: isSameTurn
            ? previousMatch.id
            : `${entry.role}-${index}-${entry.content.slice(0, 24)}`,
          role: entry.role as 'user' | 'assistant' | 'system',
          text: entry.content,
          timestamp: isSameTurn ? previousMatch.timestamp : Date.now(),
          audioData: isSameTurn ? previousMatch.audioData : undefined,
        };
      }));
  }, []);

  const loadTranscriptMessages = useCallback(async (nextTranscriptId: string) => {
    try {
      const transcript = await getPlaygroundTranscript(nextTranscriptId);
      syncMessagesFromTranscript(Array.isArray(transcript.messages) ? transcript.messages : []);
    } catch (error) {
      console.error('[Playground] Failed to load transcript messages:', error);
    }
  }, [syncMessagesFromTranscript]);

  const flushPendingAssistantPlayback = useCallback(() => {
    const pending = pendingAssistantPlaybackRef.current;
    if (!pending) {
      return;
    }

    pendingAssistantPlaybackRef.current = null;
    clientRef.current?.notifyPlaybackComplete(pending.responseId);
  }, []);

  const getPcmPlayer = useCallback(() => {
    if (!pcmPlayerRef.current) {
      pcmPlayerRef.current = new PcmStreamPlayer({
        onSpeakingChange: (speaking) => {
          assistantSpeakingRef.current = speaking;
          if (!speaking) {
            if (suppressPendingAssistantFlushRef.current) {
              suppressPendingAssistantFlushRef.current = false;
              return;
            }
            flushPendingAssistantPlayback();
          }
        },
      });
    }
    return pcmPlayerRef.current;
  }, [flushPendingAssistantPlayback]);

  const stopAudioPlayback = useCallback(() => {
    pcmPlayerRef.current?.stop();
  }, []);

  const playAudio = useCallback((base64Data: string, flushAfterEnqueue = false) => {
    try {
      const player = getPcmPlayer();
      player.enqueue(base64Data);
      if (flushAfterEnqueue) {
        player.flush();
      }
    } catch {
      // Ignore playback errors when Web Audio is unavailable.
    }
  }, [getPcmPlayer]);

  const handleServerMessage = useCallback((msg: WebClientMessage) => {
    switch (msg.type) {
      case 'session_info':
        // Handle session info from WebSocket mode
        if (msg.transcriptId) {
          setTranscriptId(msg.transcriptId);
          void loadTranscriptMessages(msg.transcriptId);
        }
        break;
      case 'audio':
        if (msg.data && modeRef.current === 'voice') {
          if (msg.responseId) {
            activeAssistantResponseIdRef.current = msg.responseId;
            interruptRequestedRef.current = false;
          }
          if (msg.responseId && interruptedResponseIdsRef.current.has(msg.responseId)) {
            break;
          }
          // Auto-play audio in voice mode
          playAudio(msg.data);
          // Store audio data with the last message for replay
          setMessages(prev => {
            const updated = [...prev];
            if (updated.length > 0) {
              updated[updated.length - 1].audioData = msg.data;
            }
            return updated;
          });
        }
        break;
      case 'transcript':
        if (msg.text && !(modeRef.current === 'voice' && transcriptId)) {
          addMessage('user', msg.text);
        }
        break;
      case 'text_done':
        if (msg.responseId) {
          activeAssistantResponseIdRef.current = msg.responseId;
          interruptRequestedRef.current = false;
        }
        if (msg.text) {
          if (modeRef.current === 'voice') {
            pendingAssistantPlaybackRef.current = {
              text: msg.text,
              responseId: msg.responseId,
            };
          } else {
            addMessage('assistant', msg.text);
          }
        }
        if (modeRef.current === 'voice') {
          pcmPlayerRef.current?.flush();
          if (!assistantSpeakingRef.current) {
            flushPendingAssistantPlayback();
          }
        }
        break;
      case 'system':
        if (msg.text) {
          addMessage('system', msg.text);
        }
        break;
      case 'tool_event':
        setToolEvents((previous) => [
          {
            id: `${msg.callId || 'tool'}-${msg.status || 'event'}-${previous.length}`,
            status: msg.status || 'completed',
            callId: msg.callId,
            name: msg.name,
            arguments: msg.arguments,
            result: msg.result,
            at: msg.at || new Date().toISOString(),
            toolType: msg.toolType || 'tool',
          },
          ...previous,
        ].slice(0, 60));
        break;
      case 'interrupt':
        console.log('[PlaygroundPage] Received interrupt from server, stopping playback');
        if (msg.responseId) {
          interruptedResponseIdsRef.current.add(msg.responseId);
        }
        interruptRequestedRef.current = false;
        suppressPendingAssistantFlushRef.current = true;
        stopAudioPlayback();
        break;
      case 'error':
        setError(msg.text || t('playground.serverError'));
        break;
    }
  }, [flushPendingAssistantPlayback, loadTranscriptMessages, playAudio, stopAudioPlayback, t, transcriptId]);

  const connectToSession = useCallback(() => {
    if (clientRef.current) {
      clientRef.current.disconnect();
    }

    if (selectedPatientId && !selectablePatients.some((p) => p.id === selectedPatientId)) {
      setError('Please select a valid patient.');
      return;
    }

    const client = new WebRealtimeClient(
      selectedPatientId || undefined,
      language,
      undefined,
      undefined,
      {
        agentProfile,
        realtimeV2Override: agentProfile !== 'heather' ? 'true' : undefined,
      }
    );
    clientRef.current = client;

    client.onConnect(() => {
      setIsConnected(true);
      setError(null);
      setMessages([]);
      setUsingHttpFallback(client.isUsingFallback());
      setCallLaunchInfo(null);
      setActiveVoiceLabCall(null);
      setToolEvents([]);
      pendingAssistantPlaybackRef.current = null;
      assistantSpeakingRef.current = false;
      interruptedResponseIdsRef.current.clear();
      suppressPendingAssistantFlushRef.current = false;
      activeAssistantResponseIdRef.current = null;
      interruptRequestedRef.current = false;

      // Get transcript ID if available (HTTP fallback sets it immediately)
      const tid = client.getTranscriptId();
      if (tid) {
        setTranscriptId(tid);
      }
    });

    client.onDisconnect(() => {
      setIsConnected(false);
      setUsingHttpFallback(false);
      pendingAssistantPlaybackRef.current = null;
      assistantSpeakingRef.current = false;
      interruptedResponseIdsRef.current.clear();
      suppressPendingAssistantFlushRef.current = false;
      activeAssistantResponseIdRef.current = null;
      interruptRequestedRef.current = false;
    });

    client.onMessage((msg: WebClientMessage) => {
      handleServerMessage(msg);
    });
    client.connect();
  }, [selectedPatientId, language, handleServerMessage, selectablePatients, agentProfile]);

  const startPhoneCall = useCallback(async () => {
    if (!selectedPatientId) {
      setError('Please select a patient before placing a call.');
      return;
    }
    if (!phoneNumber.trim()) {
      setError('Enter a phone number to call.');
      return;
    }
    if (callReadiness && !callReadiness.publiclyReachable) {
      setError(
        `Phone calls need a public callback URL in local dev. Run \`${callReadiness.recommendedCommand}\` first, then try again.`
      );
      return;
    }
    if (effectivePhoneTransport === 'sip' && callReadiness && !callReadiness.openAiSipConfigured) {
      setError(
        `OpenAI SIP is not fully configured. Set the OpenAI project webhook to ${callReadiness.sipWebhookUrl} and provide OPENAI_PROJECT_ID plus OPENAI_WEBHOOK_SECRET.`
      );
      return;
    }

    setIsLaunchingCall(true);
    setError(null);
    setToolEvents([]);

    try {
      const result = await initiatePlaygroundCall({
        patientId: selectedPatientId,
        phoneNumber,
        initiatedBy,
        agentProfile,
        transport: effectivePhoneTransport,
        interruptionMode: isRealtimePlaygroundPhoneProfile(agentProfile)
          ? interruptionMode
          : undefined,
        noiseReduction: isRealtimePlaygroundPhoneProfile(agentProfile)
          ? noiseReduction
          : undefined,
      });

      setCallLaunchInfo({
        sessionId: 'id' in result ? result.id : undefined,
        callSid: result.callSid,
        status: result.status,
        phoneNumber: phoneNumber.trim(),
        agentProfile,
        transport: 'transport' in result ? result.transport : effectivePhoneTransport,
        interruptionMode: 'interruptionMode' in result ? result.interruptionMode : interruptionMode,
        noiseReduction: 'noiseReduction' in result ? result.noiseReduction : noiseReduction,
      });
      if ('id' in result && result.id) {
        const callResult = await getPlaygroundVoiceLabCall(result.id);
        setActiveVoiceLabCall(callResult.call);
      } else {
        setActiveVoiceLabCall(null);
      }
    } catch (err) {
      console.error('Failed to launch playground call:', err);
      setError(err instanceof Error ? err.message : 'Failed to start the call.');
    } finally {
      setIsLaunchingCall(false);
    }
  }, [
    selectedPatientId,
    phoneNumber,
    initiatedBy,
    agentProfile,
    effectivePhoneTransport,
    interruptionMode,
    noiseReduction,
    callReadiness,
  ]);

  useEffect(() => {
    if (!callLaunchInfo?.sessionId) {
      return;
    }

    let cancelled = false;
    const terminalStatuses = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);

    const poll = async () => {
      try {
        const result = await getPlaygroundVoiceLabCall(callLaunchInfo.sessionId!);
        if (cancelled) {
          return;
        }
        setActiveVoiceLabCall(result.call);
        setCallLaunchInfo((current) =>
          current && current.sessionId === callLaunchInfo.sessionId
            ? { ...current, status: result.call.status }
            : current
        );
        if (!terminalStatuses.has(result.call.status)) {
          window.setTimeout(poll, 2000);
        }
      } catch (error) {
        if (!cancelled) {
          window.setTimeout(poll, 4000);
        }
      }
    };

    poll();

    return () => {
      cancelled = true;
    };
  }, [callLaunchInfo?.sessionId]);

  const stopRecording = useCallback(() => {
    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.disconnect();
      scriptProcessorRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach(track => track.stop());
      mediaStreamRef.current = null;
    }
    setIsRecording(false);
  }, []);

  const startRecording = useCallback(async () => {
    if (!clientRef.current || !isConnected || usingHttpFallback) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      mediaStreamRef.current = stream;

      // Reuse or create AudioContext at 24kHz (matches OpenAI Realtime pcm16 format)
      if (!audioContextRef.current) {
        const AudioContextCtor = window.AudioContext ?? window.webkitAudioContext;
        if (!AudioContextCtor) return;
        audioContextRef.current = new AudioContextCtor({ sampleRate: 24000 });
      }

      const ctx = audioContextRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      const source = ctx.createMediaStreamSource(stream);
      sourceNodeRef.current = source;

      // ScriptProcessor captures audio chunks; browser downsamples to ctx.sampleRate (24kHz)
      const scriptProcessor = ctx.createScriptProcessor(4096, 1, 1);
      scriptProcessorRef.current = scriptProcessor;

      scriptProcessor.onaudioprocess = (event) => {
        if (!clientRef.current) return;
        const float32 = event.inputBuffer.getChannelData(0);
        const pcm16 = floatTo16BitPCM(float32);
        const base64 = arrayBufferToBase64(pcm16.buffer);
        clientRef.current.sendAudio(base64);
      };

      source.connect(scriptProcessor);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      scriptProcessor.connect(silentGain);
      silentGain.connect(ctx.destination);

      setIsRecording(true);
    } catch (err) {
      console.error('[Playground] Failed to start recording:', err);
      if ((err as Error).name === 'NotAllowedError') {
        setError('Microphone access denied. Please allow microphone access in your browser settings.');
      } else {
        setError('Could not access microphone. Please try again.');
      }
    }
  }, [isConnected, usingHttpFallback]);

  const toggleRecording = useCallback(() => {
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  }, [isRecording, startRecording, stopRecording]);

  useEffect(() => {
    if (!transcriptId) {
      return;
    }

    void loadTranscriptMessages(transcriptId);

    dashboardWS.connect().catch((error) => {
      console.error('[Playground] Failed to connect dashboard websocket:', error);
    });

    const unsubscribe = dashboardWS.on('transcript:updated', (payload: { id?: string; transcriptId?: string }) => {
      const updatedTranscriptId = payload?.id || payload?.transcriptId;
      if (updatedTranscriptId === transcriptId) {
        void loadTranscriptMessages(transcriptId);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [loadTranscriptMessages, transcriptId]);

  useEffect(() => {
    return () => {
      if (clientRef.current) {
        clientRef.current.disconnect();
      }
      if (audioContextRef.current) {
        audioContextRef.current.close();
      }
      pcmPlayerRef.current?.close();
      pcmPlayerRef.current = null;
      // Stop mic recording on unmount
      if (scriptProcessorRef.current) { scriptProcessorRef.current.disconnect(); }
      if (sourceNodeRef.current) { sourceNodeRef.current.disconnect(); }
      if (mediaStreamRef.current) { mediaStreamRef.current.getTracks().forEach(t => t.stop()); }
    };
  }, []);

  // Stop recording when disconnected or switching to text mode
  useEffect(() => {
    if ((!isConnected || mode !== 'voice') && isRecording) {
      stopRecording();
    }
  }, [isConnected, mode, isRecording, stopRecording]);

  function addMessage(role: 'user' | 'assistant' | 'system', text: string, audioData?: string) {
    setMessages(prev => {
      const last = prev[prev.length - 1];
      if (last && last.role === role && last.text === text) return prev;

      return [...prev, {
        id: Math.random().toString(36).substring(7),
        role,
        text,
        timestamp: Date.now(),
        audioData
      }];
    });
  }

  const sendTextMessage = (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim() || !clientRef.current) return;

    addMessage('user', inputText);
    clientRef.current.sendText(inputText);
    setInputText('');
  };

  const generatePatientMessage = async () => {
    if (!clientRef.current || isGenerating || !selectedPatientId) return;

    setIsGenerating(true);
    setError(null);

    try {
      // Use patientId and transcriptId directly (already available in state)
      const result = await api.generatePatientMessage(selectedPatientId, transcriptId || undefined);

      // Add generated message to chat
      addMessage('user', result.message);

      // Send to assistant for response
      clientRef.current.sendText(result.message);
    } catch (err) {
      console.error('Failed to generate patient message:', err);
      setError('Failed to generate patient message. Please try again.');
    } finally {
      setIsGenerating(false);
    }
  };

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, liveTranscriptTurns.length]);

  // Shared header component
  const HeaderBar = () => (
    <div className="relative z-10 flex-shrink-0 border-b border-[var(--cc-line)] bg-white/85 py-3 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1500px] flex-wrap items-center justify-between gap-3 px-6 lg:px-10">
        {/* Left actions */}
        <button
          onClick={() => setShowPatientSelector(true)}
          disabled={isLoadingPatients}
          className="cc-btn cc-btn--sm"
        >
          Choose Patient
        </button>

        {/* Center mode toggle */}
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--cc-ink-soft)]">Mode:</span>
          <div className="flex rounded-xl border border-[var(--cc-line)] bg-gray-100 p-1" role="group" aria-label="Interaction mode">
            <button
              onClick={() => setMode('text')}
              disabled={usingHttpFallback && mode === 'voice'}
              aria-pressed={mode === 'text'}
              className={`flex items-center gap-2 px-4 py-1.5 text-[13px] font-semibold transition-all ${mode === 'text'
                ? 'bg-white shadow-sm'
                : ''
                }`}
              style={{ borderRadius: 9, color: mode === 'text' ? 'var(--cc-slate)' : 'var(--cc-ink-soft)' }}
            >
              <Bars3Icon className="w-4 h-4" />
              Text
            </button>
            <button
              onClick={() => setMode('voice')}
              disabled={usingHttpFallback}
              aria-pressed={mode === 'voice'}
              className={`flex items-center gap-2 px-4 py-1.5 text-[13px] font-semibold transition-all ${mode === 'voice'
                ? 'bg-white shadow-sm'
                : usingHttpFallback
                  ? 'cursor-not-allowed opacity-40'
                  : ''
                }`}
              style={{ borderRadius: 9, color: mode === 'voice' ? 'var(--cc-slate)' : 'var(--cc-ink-soft)' }}
              title={usingHttpFallback ? 'Voice mode unavailable' : ''}
            >
              <MicrophoneIcon className="w-4 h-4" />
              Speech
            </button>
          </div>
        </div>

        {/* Right actions */}
        <button
          onClick={() => setShowSummaryModal(true)}
          disabled={!selectedPatient}
          className="cc-btn cc-btn--sm"
        >
          View Patient Case
        </button>
      </div>
    </div>
  );

  const renderEmptyPanel = (message: string) => (
    <div
      className="flex h-full min-h-32 items-center justify-center rounded-xl border border-dashed border-[var(--cc-line-strong)] px-4 text-center text-[13px] text-[var(--cc-ink-soft)]"
    >
      {message}
    </div>
  );

  const renderToolEvent = (event: PlaygroundToolEvent) => (
    <div
      key={event.id}
      className="rounded-xl border px-3 py-2.5"
      style={{
        borderColor: 'var(--border)',
        background:
          event.status === 'called'
            ? 'rgba(253,182,170,0.12)'
            : event.toolType === 'escalation'
              ? 'rgba(175,207,241,0.14)'
              : 'rgba(255,255,255,0.72)',
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 truncate text-[13px] font-semibold text-[var(--cc-slate)]">
          {event.name || 'tool'} - {event.status}
        </div>
        <div className="shrink-0 text-xs" style={{ color: 'var(--fg-muted)' }}>
          {formatClock(event.at)}
        </div>
      </div>
      <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap text-xs" style={{ color: 'var(--fg-muted)' }}>
        {formatToolPayload(
          event.status === 'called'
            ? event.arguments
            : { arguments: event.arguments, result: event.result }
        )}
      </pre>
    </div>
  );

  const renderMonitorPanel = (
    title: string,
    subtitle: string,
    count: number,
    children: React.ReactNode
  ) => (
    <section
      className="cc-card flex min-h-0 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-3" style={{ borderColor: 'var(--border)' }}>
        <div className="min-w-0">
          <h2 className="truncate text-[15px] font-semibold text-[var(--cc-slate)]">
            {title}
          </h2>
          <p className="mt-0.5 truncate text-[13px] text-[var(--cc-ink-soft)]">
            {subtitle}
          </p>
        </div>
        <span
          className="shrink-0 rounded-full bg-[var(--cc-sky-bg)] px-2.5 py-1 text-xs font-semibold tabular-nums text-[var(--cc-sky-deep)]"
        >
          {count}
        </span>
      </div>
      <div className="cc-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {children}
      </div>
    </section>
  );

  // Show patient selector until a browser session or phone call is active.
  if (!hasActiveSession && !isLoadingPatients) {
    return (
      <div className={PAGE_FRAME}>
        <HeaderBar />

        {/* Patient Selection Modal */}
        <div className="cc-scroll flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-6 py-12">
          <div className="cc-card w-full max-w-[640px] p-8 sm:p-10">
            {/* Header with Heart Icon */}
            <div className="text-center mb-8">
              <div className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--cc-sky-bg)]">
                <HeartIcon className="h-7 w-7 text-[var(--cc-sky-deep)]" />
              </div>
              <h1 className="text-2xl font-semibold text-[var(--cc-slate)]">Start a Session</h1>
              <p className="mt-2 text-[15px] text-[var(--cc-ink-soft)]">Select a patient to begin the AI care conversation.</p>
            </div>

            <div className="space-y-6">
              <div>
                <label className={FIELD_LABEL}>
                  Select Patient
                </label>
                <select
                  value={selectedPatientId}
                  onChange={(e) => setSelectedPatientId(e.target.value)}
                  className={FIELD_INPUT}
                >
                  <option value="">Choose a patient...</option>
                  {selectablePatients.map(p => (
                    <option key={p.id} value={p.id}>
                      {p.firstName} {p.lastName} ({p.phone})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={FIELD_LABEL}>
                  Heather System
                </label>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {escalationProfileOptions.map((option) => {
                    const selected = agentProfile === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setAgentProfile(option.value)}
                        aria-pressed={selected}
                        className={optionCardClass(selected)}
                      >
                        <div className={OPTION_TITLE}>{option.title}</div>
                        <div className={OPTION_DESC}>
                          {option.description}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className={FIELD_LABEL}>
                  Interaction Mode
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setInteractionMode('browser')}
                    aria-pressed={interactionMode === 'browser'}
                    className={optionCardClass(interactionMode === 'browser')}
                  >
                    <div className={OPTION_TITLE}>Talk In Browser</div>
                    <div className={OPTION_DESC}>
                      Use your mic and speakers locally in playground.
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setInteractionMode('phone')}
                    aria-pressed={interactionMode === 'phone'}
                    className={optionCardClass(interactionMode === 'phone')}
                  >
                    <div className={OPTION_TITLE}>Call A Number</div>
                    <div className={OPTION_DESC}>
                      Have Heather dial a phone so you can compare call quality.
                    </div>
                  </button>
                </div>
              </div>

              {interactionMode === 'phone' && (
                <div>
                  <label className={FIELD_LABEL}>
                    Phone Number To Call
                  </label>
                  <input
                    type="tel"
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                    placeholder="+1 (555) 555-5555"
                    className={FIELD_INPUT}
                  />
                  <p className="mt-2 text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
                    Default Heather uses the existing staged call system. Realtime playground profiles use raw Realtime 2.0 prompts and media-stream calls when tools are enabled.
                  </p>
                  {agentProfile === 'simple' && (
                    <div className="mt-4">
                      <label className={FIELD_LABEL}>
                        Phone Transport
                      </label>
                      <div className="grid grid-cols-2 gap-3">
                        <button
                          type="button"
                          onClick={() => setPhoneTransport('media_stream')}
                          aria-pressed={phoneTransport === 'media_stream'}
                          className={optionCardClass(phoneTransport === 'media_stream')}
                        >
                          <div className={OPTION_TITLE}>Twilio Media Stream</div>
                          <div className={OPTION_DESC}>
                            Current bridge path: Twilio streams audio through our server to OpenAI.
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => setPhoneTransport('sip')}
                          aria-pressed={phoneTransport === 'sip'}
                          className={optionCardClass(phoneTransport === 'sip')}
                        >
                          <div className={OPTION_TITLE}>OpenAI SIP</div>
                          <div className={OPTION_DESC}>
                            Experimental path: Twilio bridges the call to OpenAI SIP, with only sideband control from our server.
                          </div>
                        </button>
                      </div>
                    </div>
                  )}
                  {isRealtimePlaygroundPhoneProfile(agentProfile) && (
                    <div className="mt-4 space-y-4">
                      <div>
                        <label className={FIELD_LABEL}>
                          Interruption Handling
                        </label>
                        <div className="grid grid-cols-2 gap-3">
                          {interruptionModeOptions.map((option) => (
                            <button
                              key={option.value}
                              type="button"
                              onClick={() => setInterruptionMode(option.value)}
                              aria-pressed={interruptionMode === option.value}
                              className={optionCardClass(interruptionMode === option.value)}
                            >
                              <div className={OPTION_TITLE}>{option.label}</div>
                              <div className={OPTION_DESC}>
                                {option.description}
                              </div>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className={FIELD_LABEL}>
                          Noise Reduction
                        </label>
                        <div
                          className="grid grid-cols-3 rounded-xl border border-[var(--cc-line)] bg-gray-100 p-1"
                          role="group"
                          aria-label="Noise reduction"
                        >
                          {noiseReductionOptions.map((option) => (
                            <button
                              key={option.value}
                              type="button"
                              onClick={() => setNoiseReduction(option.value)}
                              aria-pressed={noiseReduction === option.value}
                              className={`rounded-[9px] px-3 py-2 text-sm font-semibold transition-all ${noiseReduction === option.value
                                ? 'bg-white text-[var(--cc-slate)] shadow-sm'
                                : 'text-[var(--cc-ink-soft)]'
                                }`}
                            >
                              {option.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                  <p className="mt-4 text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">
                    Local phone testing still needs the public tunnel stack, so run `npm run dev:call` when you want the call option locally.
                  </p>
                  {agentProfile === 'simple' && phoneTransport === 'sip' && callReadiness && !callReadiness.openAiSipConfigured && (
                    <div className="cc-banner cc-banner--error mt-3 block break-words text-[13px]">
                      OpenAI SIP is not fully configured yet. Point your OpenAI project webhook to{' '}
                      <span className="font-semibold">{callReadiness.sipWebhookUrl}</span> and set
                      {' '}<span className="font-semibold">OPENAI_PROJECT_ID</span> plus{' '}
                      <span className="font-semibold">OPENAI_WEBHOOK_SECRET</span>.
                    </div>
                  )}
                  {callReadiness && !callReadiness.publiclyReachable && (
                    <div className="cc-banner cc-banner--error mt-3 block break-words text-[13px]">
                      Phone calls are not currently reachable from Twilio.
                      Run <span className="font-semibold">{callReadiness.recommendedCommand}</span> so the local dev server gets a public tunnel first.
                    </div>
                  )}
                </div>
              )}

              <button
                onClick={interactionMode === 'browser' ? connectToSession : startPhoneCall}
                disabled={
                  isConnected ||
                  !selectedPatientId ||
                  !isAuthenticated ||
                  (interactionMode === 'phone' &&
                    (!phoneNumber.trim() ||
                      isLaunchingCall ||
                      (effectivePhoneTransport === 'sip' && callReadiness != null && !callReadiness.openAiSipConfigured)))
                }
                className="cc-btn cc-btn--primary w-full !py-3.5 !text-[15px]"
              >
                {interactionMode === 'browser'
                  ? 'Start Browser Session'
                  : isLaunchingCall
                    ? 'Starting Call...'
                    : 'Place Phone Call'}
              </button>

              {callLaunchInfo && (
                <div className="rounded-xl border border-[var(--cc-line)] bg-gray-50 px-4 py-4">
                  <div className="text-[15px] font-semibold text-[var(--cc-slate)]">
                    Call started
                  </div>
                  <div className="mt-1 break-words text-sm text-[var(--cc-ink-soft)]">
                    Dialing {callLaunchInfo.phoneNumber} with {playgroundProfileLabels[callLaunchInfo.agentProfile]} via {callLaunchInfo.transport === 'sip' ? 'OpenAI SIP' : 'Twilio Media Stream'}.
                  </div>
                  <div className="mt-1 break-all text-[13px] text-[var(--cc-ink-soft)]">
                    Status: {activeVoiceLabCall?.status || callLaunchInfo.status}
                  </div>
                  {callLaunchInfo.agentProfile !== 'heather' && (
                    <div className="mt-1 break-all text-[13px] text-[var(--cc-ink-soft)]">
                      Interruption: {callLaunchInfo.interruptionMode === 'realtime_confirmed' ? 'Realtime confirmed' : 'Speech start'} · Noise reduction: {callLaunchInfo.noiseReduction === 'off' ? 'Off' : callLaunchInfo.noiseReduction === 'far_field' ? 'Far' : 'Near'}
                    </div>
                  )}
                  <div className="mt-1 break-all text-[13px] text-[var(--cc-ink-soft)]">
                    Call SID: {callLaunchInfo.callSid}
                  </div>
                  {activeVoiceLabCall && (
                    <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
                      <div className="cc-eyebrow">
                        Call Transcript
                      </div>
                      {activeVoiceLabCall.transcript.length === 0 ? (
                        <div className="mt-2 text-[13px] text-[var(--cc-ink-soft)]">
                          Waiting for transcript events from the live call.
                        </div>
                      ) : (
                        <div className="cc-scroll mt-3 max-h-52 space-y-2 overflow-y-auto pr-1">
                          {activeVoiceLabCall.transcript.map((turn) => (
                            <div
                              key={turn.id}
                              className={`max-w-[88%] rounded-2xl border px-4 py-2.5 ${turn.speaker === 'human'
                                ? 'ml-auto rounded-tr-sm border-transparent bg-[var(--cc-sky-bg)]'
                                : turn.speaker === 'agent'
                                  ? 'mr-auto rounded-tl-sm border-[var(--cc-line)] bg-white'
                                  : 'mx-auto border-dashed border-[var(--cc-line-strong)] bg-gray-50'
                                }`}
                            >
                              <div className="cc-eyebrow">
                                {turn.speaker === 'agent'
                                  ? 'Heather'
                                  : turn.speaker === 'human'
                                    ? 'Caller'
                                    : 'System'}
                              </div>
                              <div className="mt-1 break-words text-sm text-[var(--cc-slate)]">
                                {turn.text}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {isEscalationPlaygroundProfile(callLaunchInfo.agentProfile) && (
                        <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
                          <div className="cc-eyebrow">
                            Escalation Tool Results
                          </div>
                          {activeVoiceLabCall.toolLogs.filter((log) => log.name === 'create_escalation' || log.name === 'triage_escalation').length === 0 ? (
                            <div className="mt-2 text-[13px] text-[var(--cc-ink-soft)]">
                              Waiting for escalation tool calls from this live call.
                            </div>
                          ) : (
                            <div className="cc-scroll mt-3 max-h-52 space-y-2 overflow-y-auto pr-1">
                              {activeVoiceLabCall.toolLogs
                                .filter((log) => log.name === 'create_escalation' || log.name === 'triage_escalation')
                                .map((log) => (
                                  <div
                                    key={log.id}
                                    className="rounded-lg border px-3 py-2"
                                    style={{ borderColor: 'var(--border)', background: 'rgba(175,207,241,0.10)' }}
                                  >
                                    <div className="flex items-center justify-between gap-3">
                                      <div className="text-xs font-semibold" style={{ color: 'var(--mc-ink)' }}>
                                        {log.name}
                                      </div>
                                      <div className="text-xs" style={{ color: 'var(--fg-muted)' }}>
                                        {new Date(log.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                      </div>
                                    </div>
                                    <pre className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap text-xs" style={{ color: 'var(--fg-muted)' }}>
                                      {formatToolPayload({ arguments: log.arguments, result: log.result })}
                                    </pre>
                                  </div>
                                ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={PAGE_FRAME}>
      <HeaderBar />

      {/* Error Banner */}
      {error && (
        <div className="flex-shrink-0 px-4 pt-4">
          <div className="cc-banner cc-banner--error mx-auto max-w-[1800px] items-center" role="alert">
            <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="ml-auto shrink-0 rounded-lg p-1 text-current opacity-70 hover:opacity-100"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </div>
      )}

      {/* Active Monitor Workspace */}
      <main className={`flex-1 overflow-hidden px-4 py-4 ${isPhoneSession ? '' : 'pb-24'}`}>
        <div className="mx-auto flex h-full max-w-[1800px] min-h-0 flex-col gap-3">
          <div
            className="cc-card flex shrink-0 flex-wrap items-center justify-between gap-3 px-5 py-4"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-semibold text-[var(--cc-slate)]">
                  Playground Monitor
                </h1>
                <span
                  className="rounded-full bg-[var(--cc-sky-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--cc-sky-deep)]"
                >
                  {isPhoneSession ? 'Phone call' : 'Browser session'}
                </span>
                <span
                  className="rounded-full bg-[var(--cc-amber-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--cc-amber)]"
                >
                  {isPhoneSession
                    ? formatSessionStatus(activeVoiceLabCall?.status || callLaunchInfo?.status)
                    : isConnected
                      ? 'connected'
                      : 'connecting'}
                </span>
              </div>
              <p className="mt-1 truncate text-[13px] text-[var(--cc-ink-soft)]">
                {playgroundProfileLabels[callLaunchInfo?.agentProfile || agentProfile]} - {playgroundProfileDescriptions[callLaunchInfo?.agentProfile || agentProfile]}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--fg-muted)' }}>
              {selectedPatient && (
                <span className="max-w-full truncate rounded-full border border-[var(--cc-line-strong)] bg-white px-2.5 py-1">
                  {selectedPatient.firstName} {selectedPatient.lastName}
                </span>
              )}
              {callLaunchInfo?.callSid && (
                <span className="max-w-full truncate rounded-full border border-[var(--cc-line-strong)] bg-white px-2.5 py-1">
                  {callLaunchInfo.callSid}
                </span>
              )}
              {transcriptId && (
                <span className="max-w-full truncate rounded-full border border-[var(--cc-line-strong)] bg-white px-2.5 py-1">
                  Transcript {transcriptId.slice(0, 8)}
                </span>
              )}
            </div>
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 xl:grid-cols-[minmax(380px,1.35fr)_minmax(280px,0.95fr)_minmax(280px,0.95fr)_minmax(260px,0.8fr)]">
            {renderMonitorPanel(
              'Transcript',
              isPhoneSession ? 'Live call turns' : 'Browser conversation turns',
              liveTranscriptTurns.length,
              liveTranscriptTurns.length === 0 ? (
                renderEmptyPanel(isPhoneSession ? 'Waiting for live call transcript.' : 'Start talking or typing to populate the transcript.')
              ) : (
                <div className="space-y-2">
                  {liveTranscriptTurns.map((turn) => (
                    <div
                      key={turn.id}
                      className={`max-w-[88%] rounded-2xl border px-4 py-2.5 ${turn.speaker === 'human'
                        ? 'ml-auto rounded-tr-sm border-transparent bg-[var(--cc-sky-bg)]'
                        : turn.speaker === 'agent'
                          ? 'mr-auto rounded-tl-sm border-[var(--cc-line)] bg-white'
                          : 'mx-auto border-dashed border-[var(--cc-line-strong)] bg-gray-50'
                        }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="cc-eyebrow">
                          {turn.speaker === 'agent'
                            ? 'Heather'
                            : turn.speaker === 'human'
                              ? 'Caller'
                              : 'System'}
                        </div>
                        <div className="text-xs" style={{ color: 'var(--fg-muted)' }}>
                          {formatClock(turn.at)}
                        </div>
                      </div>
                      <div className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--cc-slate)]">
                        {turn.text}
                      </div>
                    </div>
                  ))}
                  <div ref={messagesEndRef} />
                </div>
              )
            )}

            {renderMonitorPanel(
              'Escalation Calls',
              'create_escalation and triage_escalation',
              escalationEvents.length,
              escalationEvents.length === 0 ? (
                renderEmptyPanel('Escalation calls and results will appear here.')
              ) : (
                <div className="space-y-2">
                  {escalationEvents.map(renderToolEvent)}
                </div>
              )
            )}

            {renderMonitorPanel(
              'Other Tool Use',
              'Weight, meds, memory, context, summary',
              otherToolEvents.length,
              otherToolEvents.length === 0 ? (
                renderEmptyPanel('Non-escalation tool calls and results will appear here.')
              ) : (
                <div className="space-y-2">
                  {otherToolEvents.map(renderToolEvent)}
                </div>
              )
            )}

            {renderMonitorPanel(
              'Notification Log',
              'Call, session, and system status',
              notificationLogItems.length,
              notificationLogItems.length === 0 ? (
                renderEmptyPanel('Session notifications will appear here.')
              ) : (
                <div className="space-y-2">
                  {notificationLogItems.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-xl border px-3 py-2.5"
                      style={{
                        borderColor:
                          item.tone === 'error'
                            ? '#F2C6BC'
                            : item.tone === 'success'
                              ? '#CBE0D6'
                              : 'var(--border)',
                        background:
                          item.tone === 'error'
                            ? '#FBE7E0'
                            : item.tone === 'success'
                              ? '#E5F0EA'
                              : item.tone === 'warning'
                                ? '#F8EADB'
                                : 'rgba(255,255,255,0.72)',
                      }}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 break-words text-[13px] font-semibold text-[var(--cc-slate)]">
                          {item.label}
                        </div>
                        {item.at && (
                          <div className="shrink-0 text-xs" style={{ color: 'var(--fg-muted)' }}>
                            {formatClock(item.at)}
                          </div>
                        )}
                      </div>
                      {item.detail && (
                        <div className="mt-1 break-words text-xs leading-relaxed" style={{ color: 'var(--fg-muted)' }}>
                          {item.detail}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )
            )}
          </div>
        </div>
      </main>

      {/* Recording indicator */}
      {!isPhoneSession && isRecording && (
        <div className="fixed bottom-[88px] left-0 right-0 z-40 flex justify-center pointer-events-none">
          <div className="flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium"
            style={{ background: 'var(--cc-red)', color: '#fff', boxShadow: 'var(--cc-shadow-md)' }}>
            <span className="w-2 h-2 rounded-full bg-white animate-pulse inline-block" />
            Listening · speak to interrupt the AI
          </div>
        </div>
      )}

      {/* Fixed Bottom Input Bar */}
      {!isPhoneSession && (
      <div className="fixed bottom-0 left-0 right-0 backdrop-blur-md border-t px-6 py-4 z-40" style={{ background: 'rgba(255,255,255,0.95)', borderColor: 'var(--border)' }}>
        <div className="max-w-4xl mx-auto">
          <form onSubmit={sendTextMessage} className="flex items-center gap-4">
            {/* Input Container */}
            <div className="flex-1 bg-white flex items-center px-5 h-14 shadow-sm border transition-all focus-within:ring-2" style={{ borderRadius: 'var(--radius-lg)', borderColor: 'var(--border)', '--tw-ring-color': 'rgba(175,207,241,0.3)' } as React.CSSProperties}>
              <input
                type="text"
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                placeholder="Type your question here..."
                className="flex-1 h-14 border-none outline-none placeholder-gray-400 bg-transparent text-base"
                style={{ color: 'var(--mc-ink)' }}
                disabled={!isConnected}
              />

              {/* Right side icons */}
              <div className="flex items-center gap-1 ml-3">
                <button
                  type="button"
                  className="p-2 rounded-lg transition-colors"
                  style={{ color: 'var(--fg-muted)' }}
                  title="Attach file"
                  aria-label="Attach file"
                >
                  <PaperClipIcon className="w-5 h-5" />
                </button>
                {mode === 'voice' && !usingHttpFallback && (
                  <button
                    type="button"
                    onClick={toggleRecording}
                    className={`p-2 rounded-lg transition-all ${isRecording ? 'animate-pulse' : ''}`}
                    style={{
                      color: isRecording ? 'var(--cc-red)' : 'var(--brand-primary)',
                      background: isRecording ? 'var(--cc-red-bg)' : 'transparent',
                      cursor: 'pointer',
                    }}
                    title={isRecording ? 'Stop microphone' : 'Start microphone'}
                    aria-label={isRecording ? 'Stop microphone' : 'Start microphone'}
                  >
                    <MicrophoneIcon className="w-5 h-5" />
                  </button>
                )}
              </div>
            </div>

            {/* Generate Button (conditionally shown based on feature flag) */}
            {features.enablePatientGenerator && (
              <button
                type="button"
                onClick={generatePatientMessage}
                disabled={!isConnected || isGenerating || !selectedPatientId}
                className="h-14 px-5 flex items-center justify-center border transition-all disabled:opacity-50 disabled:cursor-not-allowed active:scale-[0.98] text-sm font-medium"
                style={{ borderColor: 'rgba(175,207,241,0.5)', color: 'var(--brand-primary)', borderRadius: 'var(--radius-lg)' }}
                title="Generate simulated patient response"
              >
                <span>{isGenerating ? 'Generating...' : 'Generate'}</span>
              </button>
            )}

            {/* Send Button */}
            <button
              type="submit"
              disabled={!isConnected || !inputText.trim()}
              className="btn-primary h-14 px-6 flex items-center justify-center gap-2 text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed active:scale-[0.98] font-semibold"
              style={{ borderRadius: 'var(--radius-lg)' }}
            >
              <PaperAirplaneIcon className="w-5 h-5" style={{ transform: 'rotate(-45deg)' }} />
              <span>Send</span>
            </button>
          </form>
        </div>
      </div>
      )}

      {showSummaryModal && selectedPatient && (
        <PatientSummaryModal
          patient={selectedPatient}
          onClose={() => setShowSummaryModal(false)}
          onUpdate={refreshPatients}
        />
      )}

      {/* Patient selector modal for switching sessions */}
      {showPatientSelector && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center px-4 backdrop-blur-[2px]"
          style={{ background: 'rgba(31,43,55,.45)' }}
          role="dialog"
          aria-modal="true"
          aria-label="Choose patient"
        >
          <div
            className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-[20px] bg-white p-8 animate-in fade-in zoom-in-95 duration-200"
            style={{ boxShadow: 'var(--cc-shadow-lg)' }}
          >
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-lg font-semibold text-[var(--cc-slate)]">Choose Patient</h3>
                <p className="text-sm mt-1" style={{ color: 'var(--fg-muted)' }}>Select a patient to start a new session.</p>
              </div>
              <button
                onClick={() => setShowPatientSelector(false)}
                className="rounded-lg p-1.5 text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
                aria-label="Close"
              >
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>

            <div className="cc-scroll mt-6 max-h-64 min-h-0 overflow-y-auto border" style={{ borderColor: 'var(--border)', borderRadius: 'var(--radius-lg)' }}>
              {selectablePatients.map((p) => (
                <button
                  key={p.id}
                  onClick={() => setSelectedPatientId(p.id)}
                  className="w-full text-left px-4 py-4 flex items-center justify-between transition-all border-b last:border-b-0"
                  style={{
                    borderColor: 'rgba(0,0,0,0.05)',
                    background: selectedPatientId === p.id ? 'var(--bg-elevated)' : 'transparent',
                    color: 'var(--mc-ink)'
                  }}
                >
                  <div>
                    <p className="font-medium">{p.firstName} {p.lastName}</p>
                    <p className="mt-0.5 text-[13px] tabular-nums" style={{ color: 'var(--fg-muted)' }}>{p.phone}</p>
                  </div>
                  {selectedPatientId === p.id && (
                    <span className="rounded-full bg-[var(--cc-sky-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--cc-sky-deep)]">Selected</span>
                  )}
                </button>
              ))}

              {selectablePatients.length === 0 && (
                <div className="px-4 py-6 text-sm text-center" style={{ color: 'var(--fg-muted)' }}>
                  No eligible patients available.
                </div>
              )}
            </div>

            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => setShowPatientSelector(false)}
                className="btn-outline px-5 py-2.5 text-sm font-medium transition-colors"
                style={{ borderRadius: 'var(--radius-lg)' }}
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  setShowPatientSelector(false);
                  connectToSession();
                }}
                disabled={!selectedPatientId}
                className="btn-primary px-5 py-2.5 text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none transition-all"
                style={{ borderRadius: 'var(--radius-lg)' }}
              >
                Start Session
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
