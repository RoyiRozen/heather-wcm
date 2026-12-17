import { useCallback, useEffect, useRef, useState } from 'react';
import PasswordInput from '../components/PasswordInput';
import {
  ArrowPathIcon,
  Bars3Icon,
  ChatBubbleLeftRightIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DevicePhoneMobileIcon,
  EnvelopeIcon,
  LanguageIcon,
  MicrophoneIcon,
  PaperAirplaneIcon,
  PlusIcon,
  SpeakerWaveIcon,
  StopCircleIcon,
  UserCircleIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import { StarIcon as StarSolidIcon } from '@heroicons/react/24/solid';
import HeatherVoiceOrb from '../components/chat/HeatherVoiceOrb';
import BrandLogo from '../components/BrandLogo';
import TermsOfUseModal from '../components/TermsOfUseModal';
import { PcmStreamPlayer } from '../lib/pcm-stream-player';
import {
  WebRealtimeClient,
  arrayBufferToBase64,
  floatTo16BitPCM,
  type WebClientMessage,
} from '../lib/web-realtime';
import {
  captureChatEvent,
  includeMessageTextInAnalytics,
  initChatAnalytics,
  updateChatVisitorRetention,
} from '../lib/chatAnalytics';
import {
  APP_TERMS_VERSION,
  CHAT_TERMS_STORAGE_KEY,
  type StoredTermsAcceptance,
} from '../lib/terms';

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  }
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly 0: {
    readonly transcript: string;
  };
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onerror: ((event: Event) => void) | null;
  onend: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
}

interface SpeechRecognitionConstructor {
  new (): SpeechRecognitionLike;
}

type ChatMode = 'text' | 'voice';
type ChatRole = 'assistant' | 'user' | 'system';
type ChatLanguage = 'en' | 'es' | 'zh';

interface ChatMessage {
  id: string;
  role: ChatRole;
  canonicalText: string;
  displayText: string;
  timestamp: number;
  followupsCanonical?: string[];
  followupsDisplay?: string[];
  latencyMs?: number;
  messageId?: string;
  mode?: ChatMode;
  isStreaming?: boolean;
}

interface StoredConversation {
  id: string;
  patientId?: string;
  transcriptId?: string | null;
  createdAt: number;
  updatedAt: number;
  displayLanguage: ChatLanguage;
  messages: ChatMessage[];
}

interface AuthenticatedVisitor {
  id?: string;
  role?: string;
}

interface AnalyticsConversationMetrics {
  startedAt: number;
  lastInteractionAt: number;
  questionsAsked: number;
  textQuestions: number;
  voiceQuestions: number;
  quickQuestionsUsed: number;
  readAloudUses: number;
  dictationUses: number;
  interruptions: number;
  mixups: number;
  contactRequests: number;
}

interface PageAnalyticsMetrics {
  historyPanelOpens: number;
  sidebarToggles: number;
  modeSwitches: number;
  languageChanges: number;
  fallbackSeen: boolean;
}

type QuestionSource = 'text_input' | 'quick_question' | 'voice_transcript';

const CHAT_LANGUAGE_STORAGE_KEY = 'heather_chat_language';

const CHAT_DICTATION_LOCALE: Record<ChatLanguage, string> = {
  en: 'en-US',
  es: 'es-US',
  zh: 'zh-CN',
};

const CHAT_COPY = {
  en: {
    brand: 'Heather',
    title: 'Heart Failure Companion',
    subtitle: 'Professional support for questions, symptom changes, and next steps between visits.',
    greeting:
      "Hello. I'm Heather, your AI Care Companion specialized in heart failure. I can offer general education and help you decide the next safe step.",
    quickQuestions: 'Quick questions you can ask',
    newChat: 'Start new chat',
    newChatHint: 'Clear the current thread and begin a fresh conversation.',
    history: 'Recent chats',
    emptyHistory: 'Your recent conversations will appear here.',
    inputPlaceholder: 'Type your question here...',
    send: 'Send',
    textMode: 'Text',
    voiceMode: 'Voice',
    liveReady: 'Live connection ready',
    liveFallback: 'Text-only fallback',
    liveConnecting: 'Connecting',
    voiceUnavailable: 'Voice mode is unavailable because realtime connection is offline.',
    disclaimer:
      'Heather provides general education and care-navigation support. She does not diagnose, interpret tests, or replace emergency services. Call 911 for emergencies.',
    speak: 'Read aloud',
    stopSpeaking: 'Stop audio',
    voiceHint: 'Turn on the mic to start a live conversation with Heather.',
    listening: 'Listening',
    interrupt: 'Interrupt',
    backToText: 'Back to text',
    startListening: 'Start microphone',
    stopListening: 'Mute microphone',
    dictationUnsupported: 'Browser dictation is not available here.',
    micDenied: 'Microphone access was denied. Please allow microphone access and try again.',
    archivedPreview: 'New chat',
    translateLoading: 'Translating',
    selfLabel: 'You',
    contactUs: 'Contact us',
    contactUsHint: 'Leave feedback or send a direct message to the MedComm team.',
    contactTitle: 'Contact MedComm',
    contactSubtitle: 'Share feedback, report an issue, or send us a message about this chat.',
    contactName: 'Your name',
    contactEmail: 'Your email',
    contactMessage: 'Message',
    contactMessagePlaceholder: 'Tell us what you would like us to know...',
    contactMessageRequired: 'Please enter a message before sending.',
    contactRating: 'Rate your experience',
    contactCancel: 'Cancel',
    contactSend: 'Send message',
    contactSending: 'Sending...',
    contactSuccess: 'Your message was sent. We will review it by email.',
    waitlistCta: 'Join call + text waitlist',
    waitlistHint: 'Early sign-up for Heather phone calls and text check-ins.',
    waitlistTitle: 'Join the early waitlist',
    waitlistSubtitle:
      'Sign up for early access to a phone-call and text-message companion that can support your care between visits.',
    waitlistName: 'Your name',
    waitlistEmail: 'Your email',
    waitlistEmailRequired: 'Please add an email address so we can follow up.',
    waitlistPhone: 'Phone number',
    waitlistRating: 'Rate this idea',
    waitlistFeedback: 'Feedback',
    waitlistFeedbackPlaceholder: 'What would make this especially useful for you?',
    waitlistCancel: 'Cancel',
    waitlistSubmit: 'Join waitlist',
    waitlistSubmitting: 'Joining...',
    waitlistSuccess: 'You are on the early waitlist. We will follow up by email.',
    profile: 'Account',
    createAccount: 'Create your account',
    createAccountSubtitle:
      'Save your conversations and continue where you left off on any device.',
    accountName: 'Full name',
    accountEmail: 'Email',
    accountPassword: 'Password',
    accountPasswordHint: 'Use at least 8 characters.',
    accountTerms: 'I agree to the MedComm Terms of Use.',
    accountTermsRequired: 'Please accept the Terms of Use to create an account.',
    accountFieldsRequired: 'Name, email, and password are required.',
    accountSubmit: 'Create account',
    accountSubmitting: 'Creating...',
    accountSuccess: 'Account created. You can now sign in from the dashboard.',
    accountCancel: 'Cancel',
  },
  es: {
    brand: 'Heather',
    title: 'Compañera de Insuficiencia Cardíaca',
    subtitle: 'Apoyo profesional para preguntas, cambios de síntomas y próximos pasos entre visitas.',
    greeting:
      'Hola. Soy Heather, su compañera de cuidado de IA especializada en insuficiencia cardíaca. Puedo dar educación general y ayudarle a decidir el siguiente paso seguro.',
    quickQuestions: 'Preguntas rápidas que puede hacer',
    newChat: 'Iniciar chat nuevo',
    newChatHint: 'Borre el hilo actual y comience una conversación nueva.',
    history: 'Chats recientes',
    emptyHistory: 'Sus conversaciones recientes aparecerán aquí.',
    inputPlaceholder: 'Escriba su pregunta aquí...',
    send: 'Enviar',
    textMode: 'Texto',
    voiceMode: 'Voz',
    liveReady: 'Conexión en vivo lista',
    liveFallback: 'Solo texto',
    liveConnecting: 'Conectando',
    voiceUnavailable: 'El modo de voz no está disponible porque la conexión en tiempo real está fuera de línea.',
    disclaimer:
      'Heather ofrece educación general y ayuda para navegar su cuidado. No hace diagnósticos, no interpreta pruebas, y no reemplaza a los servicios de emergencia. Llame al 911 en una emergencia.',
    speak: 'Leer en voz alta',
    stopSpeaking: 'Detener audio',
    voiceHint: 'Active el micrófono para iniciar una conversación en vivo con Heather.',
    listening: 'Escuchando',
    interrupt: 'Interrumpir',
    backToText: 'Volver a texto',
    startListening: 'Activar micrófono',
    stopListening: 'Silenciar micrófono',
    dictationUnsupported: 'El dictado del navegador no está disponible aquí.',
    micDenied: 'Se negó el acceso al micrófono. Permítalo e intente otra vez.',
    archivedPreview: 'Chat nuevo',
    translateLoading: 'Traduciendo',
    selfLabel: 'Usted',
    contactUs: 'Contáctenos',
    contactUsHint: 'Deje comentarios o envíe un mensaje directo al equipo de MedComm.',
    contactTitle: 'Contactar a MedComm',
    contactSubtitle: 'Comparta comentarios, informe un problema o envíenos un mensaje sobre este chat.',
    contactName: 'Su nombre',
    contactEmail: 'Su correo electrónico',
    contactMessage: 'Mensaje',
    contactMessagePlaceholder: 'Cuéntenos qué le gustaría que supiéramos...',
    contactMessageRequired: 'Escriba un mensaje antes de enviarlo.',
    contactRating: 'Califique su experiencia',
    contactCancel: 'Cancelar',
    contactSend: 'Enviar mensaje',
    contactSending: 'Enviando...',
    contactSuccess: 'Su mensaje fue enviado. Lo revisaremos por correo electrónico.',
    waitlistCta: 'Lista de espera llamada + texto',
    waitlistHint: 'Registro anticipado para llamadas y mensajes de Heather.',
    waitlistTitle: 'Únase a la lista de espera temprana',
    waitlistSubtitle:
      'Regístrese para acceso temprano a un acompañante por llamada y mensajes de texto que apoye su cuidado entre visitas.',
    waitlistName: 'Su nombre',
    waitlistEmail: 'Su correo electrónico',
    waitlistEmailRequired: 'Agregue un correo electrónico para que podamos contactarle.',
    waitlistPhone: 'Número de teléfono',
    waitlistRating: 'Califique esta idea',
    waitlistFeedback: 'Comentarios',
    waitlistFeedbackPlaceholder: '¿Qué haría esto especialmente útil para usted?',
    waitlistCancel: 'Cancelar',
    waitlistSubmit: 'Unirse a la lista',
    waitlistSubmitting: 'Enviando...',
    waitlistSuccess: 'Ya está en la lista de espera temprana. Le escribiremos por correo.',
    profile: 'Cuenta',
    createAccount: 'Crear su cuenta',
    createAccountSubtitle:
      'Guarde sus conversaciones y continúe donde las dejó en cualquier dispositivo.',
    accountName: 'Nombre completo',
    accountEmail: 'Correo electrónico',
    accountPassword: 'Contraseña',
    accountPasswordHint: 'Use al menos 8 caracteres.',
    accountTerms: 'Acepto los Términos de Uso de MedComm.',
    accountTermsRequired: 'Acepte los Términos de Uso para crear una cuenta.',
    accountFieldsRequired: 'Nombre, correo y contraseña son obligatorios.',
    accountSubmit: 'Crear cuenta',
    accountSubmitting: 'Creando...',
    accountSuccess: 'Cuenta creada. Puede iniciar sesión desde el panel.',
    accountCancel: 'Cancelar',
  },
  zh: {
    brand: 'Heather',
    title: '心力衰竭陪伴助手',
    subtitle: '为就诊之间的问题、症状变化和下一步提供专业支持。',
    greeting: '您好。我是 Heather，专注于心力衰竭的 AI 护理助手。我可以提供一般教育，并帮助您判断下一步更安全的做法。',
    quickQuestions: '您可以直接问这些问题',
    newChat: '开始新对话',
    newChatHint: '清除当前对话并开始一个新的交流。',
    history: '最近对话',
    emptyHistory: '您最近的对话会显示在这里。',
    inputPlaceholder: '在这里输入您的问题...',
    send: '发送',
    textMode: '文字',
    voiceMode: '语音',
    liveReady: '实时连接已就绪',
    liveFallback: '仅文字',
    liveConnecting: '连接中',
    voiceUnavailable: '实时连接离线，语音模式当前不可用。',
    disclaimer:
      'Heather 提供一般教育和护理导航支持，不会做诊断、解读检查，也不能替代急诊服务。紧急情况请拨打 911。',
    speak: '朗读',
    stopSpeaking: '停止音频',
    voiceHint: '打开麦克风即可开始与 Heather 进行实时对话。',
    listening: '正在聆听',
    interrupt: '打断',
    backToText: '返回文字',
    startListening: '打开麦克风',
    stopListening: '关闭麦克风',
    dictationUnsupported: '当前浏览器不支持语音转文字。',
    micDenied: '麦克风权限被拒绝。请允许麦克风后重试。',
    archivedPreview: '新对话',
    translateLoading: '翻译中',
    selfLabel: '您',
    contactUs: '联系我们',
    contactUsHint: '留下反馈，或直接给 MedComm 团队发送消息。',
    contactTitle: '联系 MedComm',
    contactSubtitle: '分享反馈、报告问题，或就当前聊天给我们留言。',
    contactName: '您的姓名',
    contactEmail: '您的邮箱',
    contactMessage: '留言',
    contactMessagePlaceholder: '请告诉我们您想反馈的内容...',
    contactMessageRequired: '发送前请先填写留言内容。',
    contactRating: '为您的体验评分',
    contactCancel: '取消',
    contactSend: '发送消息',
    contactSending: '发送中...',
    contactSuccess: '您的消息已发送，我们会通过邮箱查看。',
    waitlistCta: '加入电话+短信候补名单',
    waitlistHint: '提前登记 Heather 的电话和短信随访服务。',
    waitlistTitle: '加入早期候补名单',
    waitlistSubtitle:
      '提前登记未来的电话与短信陪伴服务，在就诊之间继续支持您的护理过程。',
    waitlistName: '您的姓名',
    waitlistEmail: '您的邮箱',
    waitlistEmailRequired: '请填写邮箱，方便我们后续联系您。',
    waitlistPhone: '电话号码',
    waitlistRating: '为这个想法打分',
    waitlistFeedback: '反馈',
    waitlistFeedbackPlaceholder: '什么会让这个服务对您更有帮助？',
    waitlistCancel: '取消',
    waitlistSubmit: '加入候补名单',
    waitlistSubmitting: '提交中...',
    waitlistSuccess: '您已加入早期候补名单，我们会通过邮箱联系您。',
    profile: '账户',
    createAccount: '创建您的账户',
    createAccountSubtitle: '保存对话，在任何设备上继续您的交流。',
    accountName: '姓名',
    accountEmail: '邮箱',
    accountPassword: '密码',
    accountPasswordHint: '密码至少 8 位。',
    accountTerms: '我同意 MedComm 使用条款。',
    accountTermsRequired: '请接受使用条款以创建账户。',
    accountFieldsRequired: '姓名、邮箱和密码都是必填项。',
    accountSubmit: '创建账户',
    accountSubmitting: '创建中...',
    accountSuccess: '账户已创建，您可以从控制台登录。',
    accountCancel: '取消',
  },
} as const;

const STARTER_FOLLOWUPS: Record<ChatLanguage, string[]> = {
  en: [
    'What changes should I tell my care team about today?',
    'My breathing or swelling changed. What should I do next?',
    'How can I manage salt and fluids day to day?',
    'How do I know when to call my care team or 911?',
  ],
  es: [
    '¿Qué cambios debo contarle hoy a mi equipo de atención?',
    'Mi respiración o mi hinchazón cambiaron. ¿Qué debo hacer ahora?',
    '¿Cómo puedo manejar la sal y los líquidos día a día?',
    '¿Cómo sé cuándo debo llamar a mi equipo o al 911?',
  ],
  zh: [
    '今天有哪些变化需要告诉护理团队？',
    '我的呼吸或肿胀变了，我下一步该怎么做？',
    '我平时应该怎样管理盐和液体摄入？',
    '我怎么判断该联系护理团队还是拨打 911？',
  ],
};

function normalizeChatLanguage(value?: string | null): ChatLanguage {
  return value === 'es' || value === 'zh' ? value : 'en';
}

function getInitialChatLanguage(): ChatLanguage {
  try {
    const stored = localStorage.getItem(CHAT_LANGUAGE_STORAGE_KEY);
    if (stored) {
      return normalizeChatLanguage(stored);
    }

    return normalizeChatLanguage(localStorage.getItem('app_language'));
  } catch {
    return 'en';
  }
}

function ensureVisitorId() {
  const existing = localStorage.getItem('heather_chat_visitor_id');
  if (existing) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem('heather_chat_visitor_id', created);
  return created;
}

function getHistoryStorageKey(visitorId: string, patientId?: string) {
  return `heather_chat_history:${visitorId}:${patientId || 'guest'}`;
}

function getStoredTermsAcceptance(): StoredTermsAcceptance | null {
  try {
    const raw = localStorage.getItem(CHAT_TERMS_STORAGE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as StoredTermsAcceptance;
    if (!parsed?.acceptedAt || parsed.version !== APP_TERMS_VERSION) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

function getUserTermsAccepted(): boolean {
  try {
    const raw = localStorage.getItem('user');
    if (!raw) return false;
    const user = JSON.parse(raw) as { termsAccepted?: boolean };
    return user?.termsAccepted === true;
  } catch {
    return false;
  }
}

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function createGreetingMessage(language: ChatLanguage): ChatMessage {
  return {
    id: crypto.randomUUID(),
    role: 'assistant',
    canonicalText: CHAT_COPY[language].greeting,
    displayText: CHAT_COPY[language].greeting,
    timestamp: Date.now(),
    followupsCanonical: [...STARTER_FOLLOWUPS[language]],
    followupsDisplay: [...STARTER_FOLLOWUPS[language]],
  };
}

function createConversation(language: ChatLanguage, patientId?: string): StoredConversation {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    patientId,
    createdAt: now,
    updatedAt: now,
    displayLanguage: language,
    messages: [createGreetingMessage(language)],
  };
}

function sortConversations(conversations: StoredConversation[]) {
  return [...conversations].sort((left, right) => right.updatedAt - left.updatedAt);
}

function buildCarryoverContext(messages: ChatMessage[]) {
  const carryoverTurns = messages
    .filter((message) => message.role === 'assistant' || message.role === 'user')
    .slice(-8);

  if (carryoverTurns.length <= 1) {
    return '';
  }

  const summary = carryoverTurns
    .map((message) => {
      const speaker = message.role === 'assistant' ? 'Heather' : 'Patient';
      return `${speaker}: ${message.canonicalText}`.slice(0, 420);
    })
    .join('\n');

  return `Resume this heart-failure support chat naturally. Keep the existing topic and context in mind.\n\n${summary}`;
}

function getConversationPreview(conversation: StoredConversation, language: ChatLanguage) {
  const firstUserMessage = conversation.messages.find((message) => message.role === 'user');
  if (firstUserMessage?.displayText?.trim()) {
    return firstUserMessage.displayText.trim();
  }

  const firstAssistant = conversation.messages.find((message) => message.role === 'assistant');
  if (firstAssistant?.displayText?.trim()) {
    return firstAssistant.displayText.trim();
  }

  return CHAT_COPY[language].archivedPreview;
}

function getConversationTabLabel(
  conversation: StoredConversation,
  language: ChatLanguage,
  index: number,
) {
  const preview = getConversationPreview(conversation, language).replace(/\s+/g, ' ').trim();
  if (!preview || preview === CHAT_COPY[language].archivedPreview) {
    return `${CHAT_COPY[language].newChat} ${index + 1}`;
  }
  return preview.length > 22 ? `${preview.slice(0, 21).trimEnd()}…` : preview;
}

function ConversationTabs({
  conversations,
  activeConversationId,
  language,
  onSelect,
}: {
  conversations: StoredConversation[];
  activeConversationId: string | null;
  language: ChatLanguage;
  onSelect: (conversation: StoredConversation) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Conversations"
      className="flex flex-wrap items-end gap-1 border-b border-white/12 pb-px"
    >
      {conversations.map((conversation, index) => {
        const isActive = conversation.id === activeConversationId;
        return (
          <button
            key={conversation.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            title={getConversationPreview(conversation, language)}
            onClick={() => onSelect(conversation)}
            className={`group flex max-w-[150px] items-center gap-1.5 rounded-t-xl border border-b-0 px-3 py-2 text-xs font-medium transition ${
              isActive
                ? '-mb-px border-white/25 bg-white/16 text-white shadow-sm'
                : 'border-white/10 bg-white/6 text-white/70 hover:border-white/20 hover:bg-white/10 hover:text-white'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${isActive ? 'bg-[#FFB7B2]' : 'bg-white/30 group-hover:bg-white/50'}`}
            />
            <span className="truncate">{getConversationTabLabel(conversation, language, index)}</span>
          </button>
        );
      })}
    </div>
  );
}

function getStoredAuthenticatedVisitor(): AuthenticatedVisitor | null {
  try {
    const rawUser = localStorage.getItem('user');
    if (!rawUser) {
      return null;
    }

    const parsed = JSON.parse(rawUser) as AuthenticatedVisitor | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }

    return {
      id: typeof parsed.id === 'string' ? parsed.id : undefined,
      role: typeof parsed.role === 'string' ? parsed.role : undefined,
    };
  } catch {
    return null;
  }
}

function createAnalyticsConversationMetrics(startedAt = Date.now()): AnalyticsConversationMetrics {
  return {
    startedAt,
    lastInteractionAt: startedAt,
    questionsAsked: 0,
    textQuestions: 0,
    voiceQuestions: 0,
    quickQuestionsUsed: 0,
    readAloudUses: 0,
    dictationUses: 0,
    interruptions: 0,
    mixups: 0,
    contactRequests: 0,
  };
}

function normalizeAnalyticsKey(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'unknown';
}

function buildAnalyticsPreview(text: string) {
  return text.trim().replace(/\s+/g, ' ').slice(0, 180);
}

function countWords(text: string) {
  const normalized = text.trim();
  return normalized ? normalized.split(/\s+/).length : 0;
}

interface TypewriterTextProps {
  text: string;
  shouldAnimate: boolean;
  charsPerTick?: number;
  tickMs?: number;
  onComplete?: () => void;
  className?: string;
}

function TypewriterText({
  text,
  shouldAnimate,
  charsPerTick = 3,
  tickMs = 16,
  onComplete,
  className,
}: TypewriterTextProps) {
  const [revealed, setRevealed] = useState(() => (shouldAnimate ? 0 : text.length));
  const hasFiredCompleteRef = useRef(!shouldAnimate);
  const onCompleteRef = useRef(onComplete);

  useEffect(() => {
    onCompleteRef.current = onComplete;
  }, [onComplete]);

  useEffect(() => {
    if (!shouldAnimate) {
      setRevealed(text.length);
      if (!hasFiredCompleteRef.current) {
        hasFiredCompleteRef.current = true;
        onCompleteRef.current?.();
      }
      return;
    }

    let cancelled = false;
    let frame: number | null = null;
    let last = performance.now();
    let accumulated = 0;

    const step = (now: number) => {
      if (cancelled) return;
      const delta = now - last;
      last = now;
      accumulated += delta;

      setRevealed((current) => {
        if (current >= text.length) return current;
        const ticks = Math.floor(accumulated / tickMs);
        if (ticks <= 0) return current;
        accumulated -= ticks * tickMs;
        const next = Math.min(text.length, current + ticks * charsPerTick);
        if (next >= text.length && !hasFiredCompleteRef.current) {
          hasFiredCompleteRef.current = true;
          onCompleteRef.current?.();
        }
        return next;
      });

      frame = requestAnimationFrame(step);
    };

    frame = requestAnimationFrame(step);

    return () => {
      cancelled = true;
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    };
  }, [text, shouldAnimate, charsPerTick, tickMs]);

  const display = shouldAnimate ? text.slice(0, revealed) : text;
  const showCaret = shouldAnimate && revealed < text.length;

  return (
    <span className={className}>
      {display}
      {showCaret && (
        <span
          aria-hidden
          className="ml-0.5 inline-block h-[1.1em] w-[2px] translate-y-[3px] animate-pulse bg-[var(--brand-primary)]"
        />
      )}
    </span>
  );
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || `Request failed with status ${response.status}`);
  }

  return response.json() as Promise<T>;
}

export default function ChatPage() {
  const [chatLanguage, setChatLanguage] = useState<ChatLanguage>(() => getInitialChatLanguage());
  const copy = CHAT_COPY[chatLanguage];
  const patientId =
    new URLSearchParams(window.location.search).get('patientId')?.trim() || undefined;
  const visitorIdRef = useRef<string>(ensureVisitorId());
  const storageKey = getHistoryStorageKey(visitorIdRef.current, patientId);
  const chatLanguageRef = useRef(chatLanguage);

  const [conversations, setConversations] = useState<StoredConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [quickQuestionsOpen, setQuickQuestionsOpen] = useState(false);
  const [mode, setMode] = useState<ChatMode>('text');
  const [inputText, setInputText] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [usingHttpFallback, setUsingHttpFallback] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [endedConversationIds, setEndedConversationIds] = useState<Record<string, true>>({});
  const [isRecording, setIsRecording] = useState(false);
  const [isAssistantSpeaking, setIsAssistantSpeaking] = useState(false);
  const [isDictating, setIsDictating] = useState(false);
  const [isTranslating, setIsTranslating] = useState(false);
  const [liveAssistantCaption, setLiveAssistantCaption] = useState('');
  const [playingNarrationId, setPlayingNarrationId] = useState<string | null>(null);
  const [ttsLoadingId, setTtsLoadingId] = useState<string | null>(null);
  const [isVoiceKickoffPending, setIsVoiceKickoffPending] = useState(false);
  const [contactModalOpen, setContactModalOpen] = useState(false);
  const [contactName, setContactName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactMessage, setContactMessage] = useState('');
  const [contactStars, setContactStars] = useState(0);
  const [contactError, setContactError] = useState<string | null>(null);
  const [contactSuccess, setContactSuccess] = useState<string | null>(null);
  const [isSendingContact, setIsSendingContact] = useState(false);
  const [waitlistModalOpen, setWaitlistModalOpen] = useState(false);
  const [waitlistName, setWaitlistName] = useState('');
  const [waitlistEmail, setWaitlistEmail] = useState('');
  const [waitlistPhone, setWaitlistPhone] = useState('');
  const [waitlistFeedback, setWaitlistFeedback] = useState('');
  const [waitlistError, setWaitlistError] = useState<string | null>(null);
  const [waitlistSuccess, setWaitlistSuccess] = useState<string | null>(null);
  const [isSubmittingWaitlist, setIsSubmittingWaitlist] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountName, setAccountName] = useState('');
  const [accountEmail, setAccountEmail] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [accountTermsAccepted, setAccountTermsAccepted] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountSuccess, setAccountSuccess] = useState<string | null>(null);
  const [isSubmittingAccount, setIsSubmittingAccount] = useState(false);
  const revealedMessageIdsRef = useRef<Set<string>>(new Set());
  const [showTermsModal, setShowTermsModal] = useState(false);
  const [termsChecked, setTermsChecked] = useState(false);
  const [termsAcceptedAt, setTermsAcceptedAt] = useState<string | null>(() => {
    if (getUserTermsAccepted()) {
      return new Date().toISOString();
    }

    return getStoredTermsAcceptance()?.acceptedAt || null;
  });

  const authenticatedVisitorRef = useRef<AuthenticatedVisitor | null>(getStoredAuthenticatedVisitor());
  const analyticsPageSessionIdRef = useRef(crypto.randomUUID());
  const analyticsStartedAtRef = useRef(Date.now());
  const analyticsConversationMetricsRef = useRef<Record<string, AnalyticsConversationMetrics>>({});
  const analyticsSessionSummarySentRef = useRef(false);
  const pageAnalyticsMetricsRef = useRef<PageAnalyticsMetrics>({
    historyPanelOpens: 0,
    sidebarToggles: 0,
    modeSwitches: 0,
    languageChanges: 0,
    fallbackSeen: false,
  });
  const previousModeRef = useRef<ChatMode>('text');
  const previousLanguageRef = useRef<ChatLanguage>(chatLanguage);
  const previousHistoryOpenRef = useRef(false);
  const previousSidebarCollapsedRef = useRef(false);
  const previousFallbackRef = useRef(false);
  const previousErrorRef = useRef<string | null>(null);
  const previousTermsAcceptedRef = useRef<string | null>(termsAcceptedAt);

  const clientRef = useRef<WebRealtimeClient | null>(null);
  const activeConversationIdRef = useRef(activeConversationId);
  const conversationsRef = useRef<StoredConversation[]>([]);
  const modeRef = useRef<ChatMode>(mode);
  const audioContextRef = useRef<AudioContext | null>(null);
  const pcmPlayerRef = useRef<PcmStreamPlayer | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const speechRecognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const narrationAudioRef = useRef<HTMLAudioElement | null>(null);
  const translationRequestIdRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeConversation =
    conversations.find((conversation) => conversation.id === activeConversationId) || null;
  const activeTranscriptId = activeConversation?.transcriptId || null;
  const latestAssistantMessage = activeConversation
    ? [...activeConversation.messages].reverse().find((message) => message.role === 'assistant')
    : null;
  const hasAcceptedTerms = Boolean(termsAcceptedAt);
  const isConversationEnded = Boolean(
    activeConversationId && endedConversationIds[activeConversationId]
  );

  const getAnalyticsContext = useCallback((conversationId?: string) => {
    const resolvedConversationId =
      conversationId || activeConversationIdRef.current || activeConversation?.id || null;
    const conversation = resolvedConversationId
      ? conversationsRef.current.find((item) => item.id === resolvedConversationId) || null
      : null;

    return {
      conversationId: resolvedConversationId,
      transcriptId: conversation?.transcriptId || null,
      language: conversation?.displayLanguage || chatLanguageRef.current,
    };
  }, [activeConversation?.id]);

  const ensureAnalyticsConversationMetrics = useCallback((conversationId: string) => {
    const existingMetrics = analyticsConversationMetricsRef.current[conversationId];
    if (existingMetrics) {
      return existingMetrics;
    }

    const conversation = conversationsRef.current.find((item) => item.id === conversationId);
    const nextMetrics = createAnalyticsConversationMetrics(conversation?.createdAt || Date.now());
    analyticsConversationMetricsRef.current[conversationId] = nextMetrics;
    return nextMetrics;
  }, []);

  const trackFeatureUsed = useCallback((feature: string, properties: Record<string, unknown> = {}) => {
    const context = getAnalyticsContext();
    if (context.conversationId) {
      const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
      metrics.lastInteractionAt = Date.now();
    }

    captureChatEvent('chat_feature_used', {
      feature,
      conversation_id: context.conversationId,
      transcript_id: context.transcriptId,
      language: context.language,
      has_patient_context: Boolean(patientId),
      ...properties,
    });
  }, [ensureAnalyticsConversationMetrics, getAnalyticsContext, patientId]);

  const trackMixup = useCallback((mixupType: string, properties: Record<string, unknown> = {}) => {
    const context = getAnalyticsContext();
    if (context.conversationId) {
      const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
      metrics.lastInteractionAt = Date.now();
      metrics.mixups += 1;
    }

    captureChatEvent('chat_mixup_detected', {
      mixup_type: mixupType,
      conversation_id: context.conversationId,
      transcript_id: context.transcriptId,
      language: context.language,
      has_patient_context: Boolean(patientId),
      ...properties,
    });
  }, [ensureAnalyticsConversationMetrics, getAnalyticsContext, patientId]);

  const trackQuestionAsked = useCallback((text: string, source: QuestionSource) => {
    const context = getAnalyticsContext();
    if (!context.conversationId) {
      return;
    }

    const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
    metrics.lastInteractionAt = Date.now();
    metrics.questionsAsked += 1;
    if (source === 'voice_transcript') {
      metrics.voiceQuestions += 1;
    } else {
      metrics.textQuestions += 1;
    }
    if (source === 'quick_question') {
      metrics.quickQuestionsUsed += 1;
    }

    captureChatEvent('chat_question_asked', {
      conversation_id: context.conversationId,
      transcript_id: context.transcriptId,
      language: context.language,
      question_source: source,
      question_length_chars: text.length,
      question_length_words: countWords(text),
      has_patient_context: Boolean(patientId),
      ...(includeMessageTextInAnalytics()
        ? { question_preview: buildAnalyticsPreview(text) }
        : {}),
    });
  }, [ensureAnalyticsConversationMetrics, getAnalyticsContext, patientId]);

  const trackAssistantResponse = useCallback((payload: {
    text: string;
    followups?: string[];
    latencyMs?: number;
    mode?: ChatMode;
  }) => {
    const context = getAnalyticsContext();
    if (!context.conversationId) {
      return;
    }

    const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
    metrics.lastInteractionAt = Date.now();

    captureChatEvent('chat_response_received', {
      conversation_id: context.conversationId,
      transcript_id: context.transcriptId,
      language: context.language,
      response_mode: payload.mode || modeRef.current,
      response_length_chars: payload.text.length,
      response_length_words: countWords(payload.text),
      followup_count: payload.followups?.length || 0,
      latency_ms: payload.latencyMs,
      has_patient_context: Boolean(patientId),
    });
  }, [ensureAnalyticsConversationMetrics, getAnalyticsContext, patientId]);

  const capturePageSessionSummary = useCallback((exitReason: string) => {
    if (analyticsSessionSummarySentRef.current) {
      return;
    }

    analyticsSessionSummarySentRef.current = true;
    const allMetrics = Object.values(analyticsConversationMetricsRef.current);
    captureChatEvent('chat_page_session_ended', {
      page_session_id: analyticsPageSessionIdRef.current,
      exit_reason: exitReason,
      has_patient_context: Boolean(patientId),
      has_accepted_terms: Boolean(previousTermsAcceptedRef.current),
      duration_seconds: Math.max(
        0,
        Math.round((Date.now() - analyticsStartedAtRef.current) / 1000)
      ),
      conversation_count: conversationsRef.current.length,
      question_count: allMetrics.reduce((sum, metrics) => sum + metrics.questionsAsked, 0),
      text_question_count: allMetrics.reduce((sum, metrics) => sum + metrics.textQuestions, 0),
      voice_question_count: allMetrics.reduce((sum, metrics) => sum + metrics.voiceQuestions, 0),
      quick_question_count: allMetrics.reduce((sum, metrics) => sum + metrics.quickQuestionsUsed, 0),
      read_aloud_count: allMetrics.reduce((sum, metrics) => sum + metrics.readAloudUses, 0),
      dictation_count: allMetrics.reduce((sum, metrics) => sum + metrics.dictationUses, 0),
      interrupt_count: allMetrics.reduce((sum, metrics) => sum + metrics.interruptions, 0),
      mixup_count: allMetrics.reduce((sum, metrics) => sum + metrics.mixups, 0),
      contact_request_count: allMetrics.reduce((sum, metrics) => sum + metrics.contactRequests, 0),
      history_panel_open_count: pageAnalyticsMetricsRef.current.historyPanelOpens,
      sidebar_toggle_count: pageAnalyticsMetricsRef.current.sidebarToggles,
      mode_switch_count: pageAnalyticsMetricsRef.current.modeSwitches,
      language_change_count: pageAnalyticsMetricsRef.current.languageChanges,
      used_http_fallback: pageAnalyticsMetricsRef.current.fallbackSeen,
    });
  }, [patientId]);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    chatLanguageRef.current = chatLanguage;
    localStorage.setItem(CHAT_LANGUAGE_STORAGE_KEY, chatLanguage);
  }, [chatLanguage]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    const distinctId = authenticatedVisitorRef.current?.id || visitorIdRef.current;
    const retention = updateChatVisitorRetention(visitorIdRef.current);
    const analyticsEnabled = initChatAnalytics({
      distinctId,
      visitorId: visitorIdRef.current,
      isAuthenticated: Boolean(authenticatedVisitorRef.current?.id),
      userRole: authenticatedVisitorRef.current?.role,
      retention,
    });

    if (analyticsEnabled) {
      captureChatEvent('chat_page_session_started', {
        page_session_id: analyticsPageSessionIdRef.current,
        has_patient_context: Boolean(patientId),
        has_accepted_terms: Boolean(previousTermsAcceptedRef.current),
        visitor_kind: authenticatedVisitorRef.current?.id ? 'authenticated' : 'anonymous',
        is_returning_visitor: retention.isReturningVisitor,
        visit_count: retention.visitCount,
        first_seen_at: retention.firstSeenAt,
        previous_last_seen_at: retention.previousLastSeenAt,
        hours_since_last_visit: retention.hoursSinceLastVisit,
        days_since_last_visit: retention.daysSinceLastVisit,
      });

      if (retention.isReturningVisitor) {
        captureChatEvent('chat_visitor_returned', {
          page_session_id: analyticsPageSessionIdRef.current,
          visit_count: retention.visitCount,
          previous_last_seen_at: retention.previousLastSeenAt,
          hours_since_last_visit: retention.hoursSinceLastVisit,
          days_since_last_visit: retention.daysSinceLastVisit,
          visitor_kind: authenticatedVisitorRef.current?.id ? 'authenticated' : 'anonymous',
          has_patient_context: Boolean(patientId),
        });
      }
    }

    const handlePageHide = () => {
      capturePageSessionSummary('pagehide');
    };

    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      capturePageSessionSummary('unmount');
    };
  }, [capturePageSessionSummary, patientId]);

  useEffect(() => {
    conversations.forEach((conversation) => {
      ensureAnalyticsConversationMetrics(conversation.id);
    });
  }, [conversations, ensureAnalyticsConversationMetrics]);

  useEffect(() => {
    if (previousModeRef.current !== mode) {
      pageAnalyticsMetricsRef.current.modeSwitches += 1;
      trackFeatureUsed('mode_changed', {
        from_mode: previousModeRef.current,
        to_mode: mode,
      });
      previousModeRef.current = mode;
    }
  }, [mode, trackFeatureUsed]);

  useEffect(() => {
    if (previousLanguageRef.current !== chatLanguage) {
      pageAnalyticsMetricsRef.current.languageChanges += 1;
      trackFeatureUsed('language_changed', {
        from_language: previousLanguageRef.current,
        to_language: chatLanguage,
      });
      previousLanguageRef.current = chatLanguage;
    }
  }, [chatLanguage, trackFeatureUsed]);

  useEffect(() => {
    if (!previousHistoryOpenRef.current && historyOpen) {
      pageAnalyticsMetricsRef.current.historyPanelOpens += 1;
      trackFeatureUsed('history_panel_opened');
    }
    previousHistoryOpenRef.current = historyOpen;
  }, [historyOpen, trackFeatureUsed]);

  useEffect(() => {
    setQuickQuestionsOpen(false);
  }, [latestAssistantMessage?.id, activeConversationId]);

  useEffect(() => {
    if (previousSidebarCollapsedRef.current !== sidebarCollapsed) {
      pageAnalyticsMetricsRef.current.sidebarToggles += 1;
      trackFeatureUsed('history_sidebar_toggled', {
        collapsed: sidebarCollapsed,
      });
      previousSidebarCollapsedRef.current = sidebarCollapsed;
    }
  }, [sidebarCollapsed, trackFeatureUsed]);

  useEffect(() => {
    if (!previousFallbackRef.current && usingHttpFallback) {
      pageAnalyticsMetricsRef.current.fallbackSeen = true;
      trackMixup('http_fallback_activated', {
        active_mode: modeRef.current,
      });
    }
    previousFallbackRef.current = usingHttpFallback;
  }, [trackMixup, usingHttpFallback]);

  useEffect(() => {
    if (error && error !== previousErrorRef.current) {
      trackMixup(normalizeAnalyticsKey(error), {
        error_message: error,
      });
    }
    previousErrorRef.current = error;
  }, [error, trackMixup]);

  useEffect(() => {
    if (!previousTermsAcceptedRef.current && termsAcceptedAt) {
      trackFeatureUsed('terms_accepted', {
        terms_version: APP_TERMS_VERSION,
      });
    }
    previousTermsAcceptedRef.current = termsAcceptedAt;
  }, [termsAcceptedAt, trackFeatureUsed]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) {
        const initialConversation = createConversation(chatLanguageRef.current, patientId);
        setConversations([initialConversation]);
        setActiveConversationId(initialConversation.id);
        setLoaded(true);
        return;
      }

      const parsed = JSON.parse(raw) as StoredConversation[];
      if (!Array.isArray(parsed) || parsed.length === 0) {
        const initialConversation = createConversation(chatLanguageRef.current, patientId);
        setConversations([initialConversation]);
        setActiveConversationId(initialConversation.id);
        setLoaded(true);
        return;
      }

      const hydrated = sortConversations(
        parsed.map((conversation) => ({
          ...conversation,
          displayLanguage: normalizeChatLanguage(conversation.displayLanguage),
          messages: Array.isArray(conversation.messages) ? conversation.messages : [],
        }))
      );
      setConversations(hydrated);
      setActiveConversationId(hydrated[0]?.id || '');
      setLoaded(true);
    } catch {
      const initialConversation = createConversation(chatLanguageRef.current, patientId);
      setConversations([initialConversation]);
      setActiveConversationId(initialConversation.id);
      setLoaded(true);
    }
  }, [patientId, storageKey]);

  useEffect(() => {
    if (!loaded) return;
    localStorage.setItem(storageKey, JSON.stringify(conversations));
  }, [conversations, loaded, storageKey]);

  const mutateConversation = useCallback((conversationId: string, updater: (conversation: StoredConversation) => StoredConversation) => {
    setConversations((previous) =>
      sortConversations(
        previous.map((conversation) => {
          if (conversation.id !== conversationId) {
            return conversation;
          }

          const updated = updater(conversation);
          return {
            ...updated,
            updatedAt: Date.now(),
          };
        })
      )
    );
  }, []);

  const mutateActiveConversation = useCallback((updater: (conversation: StoredConversation) => StoredConversation) => {
    const conversationId = activeConversationIdRef.current;
    if (!conversationId) return;
    mutateConversation(conversationId, updater);
  }, [mutateConversation]);

  const attachTranscriptIdToActiveConversation = useCallback((nextTranscriptId: string) => {
    const context = getAnalyticsContext();
    mutateActiveConversation((conversation) => ({
      ...conversation,
      transcriptId: nextTranscriptId,
    }));

    captureChatEvent('chat_transcript_linked', {
      conversation_id: context.conversationId,
      transcript_id: nextTranscriptId,
      language: context.language,
      has_patient_context: Boolean(patientId),
    });
  }, [getAnalyticsContext, mutateActiveConversation, patientId]);

  const getPcmPlayer = useCallback(() => {
    if (!pcmPlayerRef.current) {
      pcmPlayerRef.current = new PcmStreamPlayer({
        onSpeakingChange: setIsAssistantSpeaking,
      });
    }
    return pcmPlayerRef.current;
  }, []);

  const stopAudioPlayback = useCallback(() => {
    pcmPlayerRef.current?.stop();
    setIsAssistantSpeaking(false);
  }, []);

  const playPcmAudio = useCallback((base64Data: string) => {
    try {
      getPcmPlayer().enqueue(base64Data);
    } catch {
      // Ignore playback errors when Web Audio is unavailable.
    }
  }, [getPcmPlayer]);

  const flushPcmAudio = useCallback(() => {
    pcmPlayerRef.current?.flush();
  }, []);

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
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }

    setIsRecording(false);
  }, []);

  const startRecording = useCallback(async () => {
    if (!clientRef.current || !isConnected || usingHttpFallback) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      mediaStreamRef.current = stream;

      const AudioContextCtor = window.AudioContext ?? window.webkitAudioContext;
      if (!AudioContextCtor) return;

      if (!audioContextRef.current) {
        audioContextRef.current = new AudioContextCtor({ sampleRate: 24000 });
      }

      const ctx = audioContextRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      const source = ctx.createMediaStreamSource(stream);
      sourceNodeRef.current = source;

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
      setError(null);
      setIsRecording(true);
    } catch (recordingError) {
      const errorName = (recordingError as Error).name;
      setError(errorName === 'NotAllowedError' ? copy.micDenied : copy.voiceUnavailable);
    }
  }, [copy.micDenied, copy.voiceUnavailable, isConnected, usingHttpFallback]);

  const toggleRecording = useCallback(() => {
    if (isRecording) {
      const context = getAnalyticsContext();
      if (context.conversationId) {
        const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
        metrics.lastInteractionAt = Date.now();
      }
      trackFeatureUsed('voice_recording_stopped');
      stopRecording();
      return;
    }
    trackFeatureUsed('voice_recording_started');
    void startRecording();
  }, [
    ensureAnalyticsConversationMetrics,
    getAnalyticsContext,
    isRecording,
    startRecording,
    stopRecording,
    trackFeatureUsed,
  ]);

  const stopNarration = useCallback(() => {
    narrationAudioRef.current?.pause();
    narrationAudioRef.current = null;
    setPlayingNarrationId(null);
    setTtsLoadingId(null);
  }, []);

  const appendUserMessage = useCallback((text: string) => {
    mutateActiveConversation((conversation) => {
      const lastMessage = conversation.messages[conversation.messages.length - 1];
      if (
        lastMessage &&
        lastMessage.role === 'user' &&
        lastMessage.canonicalText.trim() === text.trim()
      ) {
        return conversation;
      }

      return {
        ...conversation,
        displayLanguage: chatLanguage,
        messages: [
          ...conversation.messages,
          {
            id: crypto.randomUUID(),
            role: 'user',
            canonicalText: text,
            displayText: text,
            timestamp: Date.now(),
          },
        ],
      };
    });
  }, [chatLanguage, mutateActiveConversation]);

  const upsertStreamingAssistant = useCallback((delta: string) => {
    mutateActiveConversation((conversation) => {
      const messages = [...conversation.messages];
      const lastMessage = messages[messages.length - 1];

      if (lastMessage && lastMessage.role === 'assistant' && lastMessage.isStreaming) {
        messages[messages.length - 1] = {
          ...lastMessage,
          canonicalText: `${lastMessage.canonicalText}${delta}`,
          displayText: `${lastMessage.displayText}${delta}`,
          timestamp: Date.now(),
        };
      } else {
        messages.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          canonicalText: delta,
          displayText: delta,
          timestamp: Date.now(),
          isStreaming: true,
        });
      }

      return {
        ...conversation,
        displayLanguage: chatLanguage,
        messages,
      };
    });
  }, [chatLanguage, mutateActiveConversation]);

  const finalizeAssistantMessage = useCallback((payload: {
    text: string;
    followups?: string[];
    latencyMs?: number;
    messageId?: string;
    mode?: ChatMode;
  }) => {
    const text = payload.text.trim();
    if (!text) return;

    mutateActiveConversation((conversation) => {
      const messages = [...conversation.messages];
      const lastMessage = messages[messages.length - 1];
      const followups = payload.followups || [];

      const baseMessage: ChatMessage = {
        id: payload.messageId || crypto.randomUUID(),
        role: 'assistant',
        canonicalText: text,
        displayText: text,
        timestamp: Date.now(),
        followupsCanonical: followups,
        followupsDisplay: [...followups],
        latencyMs: payload.latencyMs,
        messageId: payload.messageId,
        mode: payload.mode,
      };

      if (lastMessage && lastMessage.role === 'assistant' && lastMessage.isStreaming) {
        messages[messages.length - 1] = {
          ...baseMessage,
          id: lastMessage.id,
        };
      } else if (
        lastMessage &&
        lastMessage.role === 'assistant' &&
        lastMessage.canonicalText.trim() === text
      ) {
        messages[messages.length - 1] = {
          ...lastMessage,
          ...baseMessage,
          id: lastMessage.id,
        };
      } else {
        messages.push(baseMessage);
      }

      return {
        ...conversation,
        displayLanguage: chatLanguage,
        messages,
      };
    });

    setLiveAssistantCaption(text);
    trackAssistantResponse({
      text,
      followups: payload.followups,
      latencyMs: payload.latencyMs,
      mode: payload.mode,
    });
  }, [chatLanguage, mutateActiveConversation, trackAssistantResponse]);

  const handleServerMessage = useCallback((message: WebClientMessage) => {
    switch (message.type) {
      case 'session_info':
        setIsVoiceKickoffPending(false);
        if (message.transcriptId) {
          attachTranscriptIdToActiveConversation(message.transcriptId);
        }
        break;
      case 'audio':
        if (message.data && modeRef.current === 'voice') {
          playPcmAudio(message.data);
        }
        break;
      case 'transcript':
        if (message.text) {
          trackQuestionAsked(message.text, 'voice_transcript');
          appendUserMessage(message.text);
        }
        break;
      case 'text_delta':
        if (message.delta) {
          setLiveAssistantCaption((previous) => `${previous}${message.delta}`);
          upsertStreamingAssistant(message.delta);
        }
        break;
      case 'text_done':
        setIsVoiceKickoffPending(false);
        if (modeRef.current === 'voice') {
          flushPcmAudio();
        }
        if (message.text) {
          if (message.transcriptId) {
            attachTranscriptIdToActiveConversation(message.transcriptId);
          }
          finalizeAssistantMessage({
            text: message.text,
            followups: message.followups,
            latencyMs: message.latencyMs,
            messageId: message.messageId,
            mode: message.mode,
          });
        }
        break;
      case 'system':
        if (message.text) {
          mutateActiveConversation((conversation) => ({
            ...conversation,
            messages: [
              ...conversation.messages,
              {
                id: crypto.randomUUID(),
                role: 'system',
                canonicalText: message.text!,
                displayText: message.text!,
                timestamp: Date.now(),
              },
            ],
          }));
        }
        break;
      case 'interrupt':
        {
          const context = getAnalyticsContext();
          if (context.conversationId) {
            const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
            metrics.lastInteractionAt = Date.now();
            metrics.interruptions += 1;
          }
        }
        trackFeatureUsed('assistant_interrupted');
        stopAudioPlayback();
        break;
      case 'error':
        setIsVoiceKickoffPending(false);
        setError(message.text || copy.voiceUnavailable);
        break;
      case 'conversation_ended':
        setIsVoiceKickoffPending(false);
        stopRecording();
        stopAudioPlayback();
        if (activeConversationIdRef.current) {
          const endedConversationId = activeConversationIdRef.current;
          setEndedConversationIds((previous) => ({
            ...previous,
            [endedConversationId]: true,
          }));
          mutateConversation(endedConversationId, (conversation) => ({
            ...conversation,
            messages: [
              ...conversation.messages,
              {
                id: crypto.randomUUID(),
                role: 'system',
                canonicalText: 'Conversation ended. Heather will follow up soon.',
                displayText: 'Conversation ended. Heather will follow up soon.',
                timestamp: Date.now(),
              },
            ],
          }));
        }
        break;
      default:
        break;
    }
  }, [
    attachTranscriptIdToActiveConversation,
    appendUserMessage,
    copy.voiceUnavailable,
    ensureAnalyticsConversationMetrics,
    finalizeAssistantMessage,
    getAnalyticsContext,
    mutateActiveConversation,
    mutateConversation,
    flushPcmAudio,
    playPcmAudio,
    stopAudioPlayback,
    stopRecording,
    trackFeatureUsed,
    trackQuestionAsked,
    upsertStreamingAssistant,
  ]);

  const reconnectTransport = useCallback((conversationId: string, targetLanguage: ChatLanguage) => {
    if (!termsAcceptedAt) return;

    const conversation = conversationsRef.current.find((item) => item.id === conversationId);
    if (!conversation) return;

    stopRecording();
    setLiveAssistantCaption('');
    stopAudioPlayback();
    setIsConnected(false);
    setUsingHttpFallback(false);

    clientRef.current?.disconnect();
    const carryoverContext = buildCarryoverContext(conversation.messages);
    const client = new WebRealtimeClient(
      patientId,
      targetLanguage,
      carryoverContext || undefined,
      undefined,
      {
        experience: 'patient-chat',
        autogreet: false,
        fallbackApiNamespace: 'chat',
        conversationId: conversation.id,
        visitorId: visitorIdRef.current,
        termsAcceptedAt,
        termsVersion: APP_TERMS_VERSION,
      }
    );
    clientRef.current = client;

    client.onConnect(() => {
      setIsConnected(true);
      setUsingHttpFallback(client.isUsingFallback());
      const nextTranscriptId = client.getTranscriptId();
      if (nextTranscriptId) {
        attachTranscriptIdToActiveConversation(nextTranscriptId);
      }
    });

    client.onDisconnect(() => {
      setIsVoiceKickoffPending(false);
      setIsConnected(false);
    });

    client.onMessage(handleServerMessage);
    client.connect();
  }, [
    attachTranscriptIdToActiveConversation,
    handleServerMessage,
    patientId,
    stopAudioPlayback,
    stopRecording,
    termsAcceptedAt,
  ]);

  useEffect(() => {
    if (!loaded || !activeConversationId || !hasAcceptedTerms) return;
    if (endedConversationIds[activeConversationId]) return;
    reconnectTransport(activeConversationId, chatLanguage);

    return () => {
      clientRef.current?.disconnect();
    };
  }, [
    activeConversationId,
    chatLanguage,
    endedConversationIds,
    hasAcceptedTerms,
    loaded,
    reconnectTransport,
  ]);

  useEffect(() => {
    if (!loaded || !activeConversationId) return;

    trackFeatureUsed('conversation_viewed', {
      selected_conversation_id: activeConversationId,
      transcript_id: activeTranscriptId,
    });
  }, [activeConversationId, activeTranscriptId, loaded, trackFeatureUsed]);

  useEffect(() => {
    if (!loaded || !activeConversationId) return;
    const conversation = conversations.find((item) => item.id === activeConversationId);
    if (!conversation || conversation.displayLanguage === chatLanguage) return;

    const requestId = translationRequestIdRef.current + 1;
    translationRequestIdRef.current = requestId;
    setIsTranslating(true);
    trackFeatureUsed('conversation_translated', {
      target_language: chatLanguage,
    });

    const items: Array<{ type: 'message' | 'followup'; messageId: string; index?: number; text: string }> = [];
    conversation.messages.forEach((message) => {
      items.push({ type: 'message', messageId: message.id, text: message.canonicalText });
      message.followupsCanonical?.forEach((followup, index) => {
        items.push({ type: 'followup', messageId: message.id, index, text: followup });
      });
    });

    void postJson<{ translations: string[] }>('/api/chat/translate', {
      texts: items.map((item) => item.text),
      targetLanguage: chatLanguage,
    })
      .then((response) => {
        if (translationRequestIdRef.current !== requestId) return;
        const translationMap = new Map<string, string>();
        items.forEach((item, index) => {
          translationMap.set(
            item.type === 'message'
              ? `message:${item.messageId}`
              : `followup:${item.messageId}:${item.index}`,
            response.translations[index] || item.text
          );
        });

        mutateConversation(conversation.id, (currentConversation) => ({
          ...currentConversation,
          displayLanguage: chatLanguage,
          messages: currentConversation.messages.map((message) => ({
            ...message,
            displayText:
              translationMap.get(`message:${message.id}`) || message.displayText,
            followupsDisplay: message.followupsCanonical?.map((_, index) =>
              translationMap.get(`followup:${message.id}:${index}`) ||
              message.followupsDisplay?.[index] ||
              message.followupsCanonical?.[index] ||
              ''
            ),
          })),
        }));
      })
      .catch((translationError) => {
        if (translationRequestIdRef.current !== requestId) return;
        console.error('Failed to translate chat conversation', translationError);
      })
      .finally(() => {
        if (translationRequestIdRef.current === requestId) {
          setIsTranslating(false);
        }
      });
  }, [activeConversationId, chatLanguage, conversations, loaded, mutateConversation, trackFeatureUsed]);

  useEffect(() => {
    if ((!isConnected || mode !== 'voice' || usingHttpFallback) && isRecording) {
      stopRecording();
    }
  }, [isConnected, isRecording, mode, stopRecording, usingHttpFallback]);

  useEffect(() => {
    if (usingHttpFallback && mode === 'voice') {
      setMode('text');
      setError(copy.voiceUnavailable);
    }
  }, [copy.voiceUnavailable, mode, usingHttpFallback]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeConversation?.messages, liveAssistantCaption]);

  useEffect(() => {
    return () => {
      clientRef.current?.disconnect();
      stopRecording();
      stopAudioPlayback();
      stopNarration();
      pcmPlayerRef.current?.close();
      pcmPlayerRef.current = null;
      if (audioContextRef.current) {
        void audioContextRef.current.close();
      }
    };
  }, [stopAudioPlayback, stopNarration, stopRecording]);

  const handleAcceptTerms = useCallback(() => {
    const acceptedAt = new Date().toISOString();
    const acceptanceRecord: StoredTermsAcceptance = {
      acceptedAt,
      version: APP_TERMS_VERSION,
    };

    localStorage.setItem(CHAT_TERMS_STORAGE_KEY, JSON.stringify(acceptanceRecord));
    setTermsAcceptedAt(acceptedAt);
    setTermsChecked(true);
    setShowTermsModal(false);
    setError(null);
  }, []);

  const handleCreateConversation = useCallback(() => {
    const nextConversation = createConversation(chatLanguage, patientId);
    ensureAnalyticsConversationMetrics(nextConversation.id);
    setConversations((previous) => sortConversations([nextConversation, ...previous]));
    setActiveConversationId(nextConversation.id);
    setMode('text');
    setInputText('');
    setLiveAssistantCaption('');
    setQuickQuestionsOpen(false);
    setHistoryOpen(false);
    setError(null);
    captureChatEvent('chat_conversation_started', {
      conversation_id: nextConversation.id,
      language: chatLanguage,
      has_patient_context: Boolean(patientId),
      started_from: 'new_chat_button',
    });
    trackFeatureUsed('new_chat_started', {
      conversation_id: nextConversation.id,
    });
  }, [chatLanguage, ensureAnalyticsConversationMetrics, patientId, trackFeatureUsed]);

  const openContactModal = useCallback(() => {
    setWaitlistModalOpen(false);
    setContactModalOpen(true);
    setContactError(null);
    setContactSuccess(null);
    trackFeatureUsed('contact_modal_opened');
  }, [trackFeatureUsed]);

  const closeContactModal = useCallback(() => {
    if (isSendingContact) return;
    setContactModalOpen(false);
  }, [isSendingContact]);

  const openWaitlistModal = useCallback(() => {
    setContactModalOpen(false);
    setWaitlistModalOpen(true);
    setWaitlistError(null);
    setWaitlistSuccess(null);
    trackFeatureUsed('waitlist_modal_opened');
  }, [trackFeatureUsed]);

  const closeWaitlistModal = useCallback(() => {
    if (isSubmittingWaitlist) return;
    setWaitlistModalOpen(false);
  }, [isSubmittingWaitlist]);

  const openAccountModal = useCallback(() => {
    setContactModalOpen(false);
    setWaitlistModalOpen(false);
    setAccountModalOpen(true);
    setAccountError(null);
    setAccountSuccess(null);
    trackFeatureUsed('account_modal_opened');
  }, [trackFeatureUsed]);

  const closeAccountModal = useCallback(() => {
    if (isSubmittingAccount) return;
    setAccountModalOpen(false);
  }, [isSubmittingAccount]);

  const handleAccountSubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();

      const trimmedName = accountName.trim();
      const trimmedEmail = accountEmail.trim();
      const password = accountPassword;

      if (!trimmedName || !trimmedEmail || !password) {
        setAccountError(copy.accountFieldsRequired);
        return;
      }

      if (!accountTermsAccepted) {
        setAccountError(copy.accountTermsRequired);
        return;
      }

      try {
        setIsSubmittingAccount(true);
        setAccountError(null);
        setAccountSuccess(null);

        const result = await postJson<{ user: unknown; linkedTranscripts?: number }>(
          '/api/auth/register',
          {
            name: trimmedName,
            email: trimmedEmail,
            password,
            termsAccepted: true,
            visitorId: visitorIdRef.current,
          }
        );

        trackFeatureUsed('account_created', {
          email_provided: true,
          linked_transcripts: result.linkedTranscripts ?? 0,
        });
        setAccountSuccess(copy.accountSuccess);
        setAccountName('');
        setAccountEmail('');
        setAccountPassword('');
        setAccountTermsAccepted(false);
      } catch (submitError) {
        const message =
          submitError instanceof Error
            ? submitError.message
            : 'Failed to create account.';
        trackMixup('account_submit_failed', { error_message: message });
        setAccountError(message);
      } finally {
        setIsSubmittingAccount(false);
      }
    },
    [
      accountEmail,
      accountName,
      accountPassword,
      accountTermsAccepted,
      copy.accountFieldsRequired,
      copy.accountSuccess,
      copy.accountTermsRequired,
      trackFeatureUsed,
      trackMixup,
    ]
  );

  const handleContactSubmit = useCallback(async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const trimmedMessage = contactMessage.trim();
    if (!trimmedMessage) {
      setContactError(copy.contactMessageRequired);
      return;
    }

    try {
      setIsSendingContact(true);
      setContactError(null);
      setContactSuccess(null);

      await postJson<{ status: string }>('/api/chat/contact', {
        name: contactName.trim() || undefined,
        email: contactEmail.trim() || undefined,
        message: trimmedMessage,
        stars: contactStars || undefined,
        language: chatLanguage,
        patientId,
        transcriptId: activeTranscriptId,
        conversationId: activeConversationId,
      });

      const context = getAnalyticsContext();
      if (context.conversationId) {
        const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
        metrics.lastInteractionAt = Date.now();
        metrics.contactRequests += 1;
      }

      trackFeatureUsed('contact_support_requested', {
        message_length_chars: trimmedMessage.length,
        rating: contactStars || undefined,
      });
      setContactSuccess(copy.contactSuccess);
      setContactMessage('');
      setContactName('');
      setContactEmail('');
      setContactStars(0);
    } catch (submitError) {
      trackMixup('contact_submit_failed', {
        error_message:
          submitError instanceof Error ? submitError.message : 'Failed to send contact message.',
      });
      setContactError(
        submitError instanceof Error ? submitError.message : 'Failed to send contact message.'
      );
    } finally {
      setIsSendingContact(false);
    }
  }, [
    activeConversationId,
    chatLanguage,
    contactEmail,
    contactMessage,
    contactName,
    contactStars,
    copy.contactMessageRequired,
    copy.contactSuccess,
    ensureAnalyticsConversationMetrics,
    getAnalyticsContext,
    patientId,
    activeTranscriptId,
    trackFeatureUsed,
    trackMixup,
  ]);

  const handleWaitlistSubmit = useCallback(async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const trimmedEmail = waitlistEmail.trim();
    const trimmedFeedback = waitlistFeedback.trim();

    if (!trimmedEmail) {
      setWaitlistError(copy.waitlistEmailRequired);
      return;
    }

    try {
      setIsSubmittingWaitlist(true);
      setWaitlistError(null);
      setWaitlistSuccess(null);

      await postJson<{ status: string }>('/api/chat/waitlist', {
        name: waitlistName.trim() || undefined,
        email: trimmedEmail,
        phone: waitlistPhone.trim() || undefined,
        message: trimmedFeedback || undefined,
        language: chatLanguage,
        patientId,
        transcriptId: activeTranscriptId,
        conversationId: activeConversationId,
      });

      trackFeatureUsed('waitlist_requested', {
        has_phone: Boolean(waitlistPhone.trim()),
        feedback_length_chars: trimmedFeedback.length,
      });
      setWaitlistSuccess(copy.waitlistSuccess);
      setWaitlistName('');
      setWaitlistEmail('');
      setWaitlistPhone('');
      setWaitlistFeedback('');
    } catch (submitError) {
      trackMixup('waitlist_submit_failed', {
        error_message:
          submitError instanceof Error ? submitError.message : 'Failed to submit waitlist request.',
      });
      setWaitlistError(
        submitError instanceof Error ? submitError.message : 'Failed to submit waitlist request.'
      );
    } finally {
      setIsSubmittingWaitlist(false);
    }
  }, [
    activeConversationId,
    activeTranscriptId,
    chatLanguage,
    copy.waitlistEmailRequired,
    copy.waitlistSuccess,
    patientId,
    trackFeatureUsed,
    trackMixup,
    waitlistEmail,
    waitlistFeedback,
    waitlistName,
    waitlistPhone,
  ]);

  const sendQuestion = useCallback((text: string, source: QuestionSource = 'text_input') => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!clientRef.current || !isConnected) {
      setError(copy.liveConnecting);
      return;
    }

    setError(null);
    setInputText('');
    setLiveAssistantCaption('');
    trackQuestionAsked(trimmed, source);
    appendUserMessage(trimmed);
    clientRef.current.sendText(trimmed);
  }, [appendUserMessage, copy.liveConnecting, isConnected, trackQuestionAsked]);

  const handleSubmit = useCallback((event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    sendQuestion(inputText, 'text_input');
  }, [inputText, sendQuestion]);

  const handleVoiceOrbPress = useCallback(() => {
    if (usingHttpFallback) {
      setError(copy.voiceUnavailable);
      return;
    }

    if (!clientRef.current || !isConnected) {
      setError(copy.liveConnecting);
      return;
    }

    const currentConversation =
      conversationsRef.current.find((conversation) => conversation.id === activeConversationIdRef.current) ||
      null;
    const userTurnCount =
      currentConversation?.messages.filter((message) => message.role === 'user').length || 0;
    const assistantTurnCount =
      currentConversation?.messages.filter((message) => message.role === 'assistant').length || 0;
    const shouldKickoffAssistant = userTurnCount === 0 && assistantTurnCount <= 1;

    if (shouldKickoffAssistant && !isVoiceKickoffPending && !isRecording) {
      setError(null);
      setLiveAssistantCaption('');
      setIsVoiceKickoffPending(true);
      trackFeatureUsed('voice_assistant_kickoff_requested');
      clientRef.current.requestAssistantTurn();
      return;
    }

    toggleRecording();
  }, [
    copy.liveConnecting,
    copy.voiceUnavailable,
    isConnected,
    isRecording,
    isVoiceKickoffPending,
    trackFeatureUsed,
    toggleRecording,
    usingHttpFallback,
  ]);

  const toggleDictation = useCallback(() => {
    const SpeechRecognitionCtor =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognitionCtor) {
      setError(copy.dictationUnsupported);
      trackMixup('dictation_unsupported');
      return;
    }

    if (isDictating) {
      trackFeatureUsed('dictation_stopped');
      speechRecognitionRef.current?.stop();
      return;
    }

    const recognition = new SpeechRecognitionCtor();
    recognition.lang = CHAT_DICTATION_LOCALE[chatLanguage];
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let transcript = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        transcript += event.results[index][0].transcript;
      }
      setInputText(transcript.trim());
    };
    recognition.onerror = () => {
      setIsDictating(false);
      trackMixup('dictation_error');
    };
    recognition.onend = () => {
      setIsDictating(false);
    };

    speechRecognitionRef.current = recognition;
    recognition.start();
    setIsDictating(true);
    const context = getAnalyticsContext();
    if (context.conversationId) {
      const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
      metrics.lastInteractionAt = Date.now();
      metrics.dictationUses += 1;
    }
    trackFeatureUsed('dictation_started');
  }, [
    chatLanguage,
    copy.dictationUnsupported,
    ensureAnalyticsConversationMetrics,
    getAnalyticsContext,
    isDictating,
    trackFeatureUsed,
    trackMixup,
  ]);

  const handleReadAloud = useCallback(async (message: ChatMessage) => {
    if (playingNarrationId === message.id) {
      trackFeatureUsed('read_aloud_stopped');
      stopNarration();
      return;
    }

    try {
      stopAudioPlayback();
      stopNarration();
      setTtsLoadingId(message.id);
      const context = getAnalyticsContext();
      if (context.conversationId) {
        const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
        metrics.lastInteractionAt = Date.now();
        metrics.readAloudUses += 1;
      }
      trackFeatureUsed('read_aloud_requested', {
        target_message_id: message.id,
      });

      const response = await postJson<{ audioUrl: string }>('/api/chat/tts', {
        text: message.canonicalText,
      });

      const audio = new Audio(response.audioUrl);
      narrationAudioRef.current = audio;
      audio.onended = () => {
        setPlayingNarrationId(null);
        setTtsLoadingId(null);
      };
      setPlayingNarrationId(message.id);
      setTtsLoadingId(null);
      await audio.play();
    } catch (ttsError) {
      console.error('Failed to play TTS audio', ttsError);
      setTtsLoadingId(null);
      setPlayingNarrationId(null);
      setError(copy.voiceUnavailable);
      trackMixup('tts_playback_failed', {
        error_message: ttsError instanceof Error ? ttsError.message : 'Unknown TTS error',
      });
    }
  }, [
    copy.voiceUnavailable,
    ensureAnalyticsConversationMetrics,
    getAnalyticsContext,
    playingNarrationId,
    stopAudioPlayback,
    stopNarration,
    trackFeatureUsed,
    trackMixup,
  ]);

  if (!hasAcceptedTerms) {
    return (
      <div className="mc-app min-h-screen bg-[var(--bg)] text-[var(--fg)]">
        <div className="flex min-h-screen items-center justify-center bg-[radial-gradient(circle_at_top,rgba(255,255,255,0.95),rgba(255,255,255,0.9)_30%,rgba(175,207,241,0.18)_72%,rgba(253,182,170,0.1)_100%)] px-4 py-10">
          <div className="w-full max-w-2xl rounded-[32px] border border-white/70 bg-white/88 p-8 shadow-[0_24px_80px_rgba(17,44,75,0.12)] backdrop-blur-xl">
            <div className="flex justify-center">
              <a href="/dashboard" className="flex items-center">
                <BrandLogo variant="horizontal" className="h-10 w-auto" />
              </a>
            </div>
            <div className="mt-8 text-center">
              <div className="text-xs font-semibold uppercase tracking-[0.24em] text-[#2f6da7]">
                Terms Required
              </div>
              <h1 className="mt-3 text-3xl font-semibold text-[var(--mc-ink)]">
                Review the terms before starting chat
              </h1>
              <p className="mx-auto mt-4 max-w-xl text-sm leading-6 text-[var(--fg-muted)]">
                Heather provides general informational support only. It is not medical advice, not a diagnosis, not treatment, and not a medical recommendation.
              </p>
            </div>

            <div className="mt-8 rounded-[28px] border border-[rgba(175,207,241,0.28)] bg-[rgba(175,207,241,0.10)] p-5 text-sm leading-6 text-[var(--mc-ink)]">
              You are solely responsible for any decisions or actions you take based on this chat. If you have a medical emergency, call 911 immediately. By continuing, you confirm that you have read and agree to the MedComm Consult Terms of Use and Data Privacy Policy.
            </div>

            <label className="mt-6 flex items-start gap-3 rounded-[24px] border border-white/70 bg-white px-5 py-4 text-sm text-[var(--mc-ink)] shadow-sm">
              <input
                type="checkbox"
                checked={termsChecked}
                onChange={(event) => setTermsChecked(event.target.checked)}
                className="mt-1 h-4 w-4 rounded border-slate-300 text-[#699AD6] focus:ring-[#A7CFF2]"
              />
              <span>
                I have read and agree to the{' '}
                <button
                  type="button"
                  onClick={() => setShowTermsModal(true)}
                  className="font-semibold text-[#4E7BA6] underline decoration-1 underline-offset-4 hover:text-[#3F6589]"
                >
                  Terms of Use
                </button>
                .
              </span>
            </label>

            <div className="mt-6 flex flex-col gap-3 sm:flex-row">
              <button
                type="button"
                onClick={() => setShowTermsModal(true)}
                className="inline-flex flex-1 items-center justify-center rounded-[22px] border border-[rgba(175,207,241,0.4)] bg-white px-5 py-4 text-sm font-semibold text-[var(--mc-ink)] shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
              >
                Read terms
              </button>
              <button
                type="button"
                disabled={!termsChecked}
                onClick={handleAcceptTerms}
                className="inline-flex flex-1 items-center justify-center rounded-[22px] bg-[#D2553F] px-5 py-4 text-sm font-semibold text-white shadow-[0_14px_32px_rgba(210,85,63,0.24)] transition hover:bg-[#B9452F] hover:shadow-[0_18px_38px_rgba(210,85,63,0.3)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                Agree and continue
              </button>
            </div>
          </div>
        </div>
        {showTermsModal && <TermsOfUseModal onClose={() => setShowTermsModal(false)} />}
      </div>
    );
  }

  const connectionLabel = isConversationEnded
    ? 'Conversation ended'
    : usingHttpFallback
    ? copy.liveFallback
    : isConnected
      ? null
      : copy.liveConnecting;

  const voiceOrbStatus = isConversationEnded
    ? 'disabled'
    : usingHttpFallback
    ? 'disabled'
    : isRecording
      ? 'listening'
      : isVoiceKickoffPending || isAssistantSpeaking || !!liveAssistantCaption
        ? 'speaking'
        : isConnected
          ? 'ready'
          : 'idle';

  const showQuickQuestions =
    latestAssistantMessage &&
    latestAssistantMessage.followupsDisplay &&
    latestAssistantMessage.followupsDisplay.length > 0;
  const contentMaxWidthClass = sidebarCollapsed ? 'max-w-[1380px]' : 'max-w-[1200px]';

  return (
    <div className="mc-app h-screen overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      <div className="flex h-full flex-col bg-[radial-gradient(circle_at_top,rgba(255,255,255,0.95),rgba(255,255,255,0.9)_30%,rgba(175,207,241,0.18)_72%,rgba(253,182,170,0.1)_100%)]">
        <header className="z-30 shrink-0 border-b border-[#334152] bg-[#1f2b37] shadow-[0_8px_20px_rgba(4,19,38,0.22)] backdrop-blur-xl">
          <div className="mx-auto flex max-w-[1500px] items-center justify-between gap-4 px-4 py-4 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setSidebarCollapsed((previous) => !previous)}
                className="hidden h-12 w-12 items-center justify-center rounded-2xl border border-white/20 bg-white/10 text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-white/20 hover:shadow-md lg:inline-flex"
                aria-label={sidebarCollapsed ? 'Open chat history' : 'Close chat history'}
              >
                {sidebarCollapsed ? <ChevronRightIcon className="h-6 w-6" /> : <Bars3Icon className="h-6 w-6" />}
              </button>
              <button
                type="button"
                onClick={() => setHistoryOpen(true)}
                className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-white/20 bg-white/10 text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-white/20 hover:shadow-md lg:hidden"
                aria-label="Open chat history"
              >
                <Bars3Icon className="h-6 w-6" />
              </button>
              <a href="/dashboard" className="flex shrink-0 items-center">
                <BrandLogo variant="horizontal" className="h-6 w-auto sm:h-[35px] md:h-10" />
              </a>
            </div>

            <div className="hidden flex-1 text-center lg:block">
              <p className="mx-auto max-w-2xl text-sm text-white/80">{copy.subtitle}</p>
            </div>

            <div className="flex items-center gap-3">
              <div className="hidden rounded-full border border-white/20 bg-white/10 p-1 shadow-sm sm:flex">
                <button
                  type="button"
                  onClick={() => setMode('text')}
                  className={`rounded-full px-4 py-2 text-sm font-medium transition ${mode === 'text' ? 'bg-[#F27F68] text-[#112c4b] shadow-sm' : 'text-white/80 hover:text-white'}`}
                >
                  {copy.textMode}
                </button>
                <button
                  type="button"
                  onClick={() => setMode('voice')}
                  disabled={usingHttpFallback}
                  className={`rounded-full px-4 py-2 text-sm font-medium transition ${mode === 'voice' && !usingHttpFallback ? 'bg-[#F27F68] text-[#112c4b] shadow-sm' : 'text-white/80 hover:text-white'} disabled:cursor-not-allowed disabled:opacity-45`}
                >
                  {copy.voiceMode}
                </button>
              </div>

              <label className="flex h-11 min-w-0 items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 text-sm sm:px-4 text-white shadow-sm focus-within:ring-2 focus-within:ring-[#A7CFF2]">
                <LanguageIcon className="hidden h-5 w-5 shrink-0 text-white/70 sm:block" aria-hidden="true" />
                <select
                  value={chatLanguage}
                  onChange={(event) => setChatLanguage(normalizeChatLanguage(event.target.value))}
                  className="h-full min-w-0 max-w-[5.5rem] bg-transparent text-white focus:shadow-none focus:outline-none sm:max-w-none"
                  aria-label="Language"
                >
                  <option value="en">English</option>
                  <option value="es">Español</option>
                  <option value="zh">Mandarin 中文</option>
                </select>
                {isTranslating && (
                  <ArrowPathIcon className="h-4 w-4 animate-spin text-[var(--brand-primary)]" />
                )}
              </label>

              {connectionLabel && (
                <div className={`hidden rounded-full px-3 py-2 text-xs font-semibold shadow-sm sm:inline-flex ${usingHttpFallback ? 'bg-[#F27F68]/20 text-[#ffd6ce]' : 'bg-white/10 text-white/85'}`}>
                  {connectionLabel}
                </div>
              )}

              <button
                type="button"
                onClick={openAccountModal}
                className="inline-flex h-11 items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 text-sm font-medium text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-white/20 hover:shadow-md"
                aria-label={copy.profile}
              >
                <UserCircleIcon className="h-6 w-6 text-white/85" />
                <span className="hidden sm:inline">{copy.profile}</span>
              </button>
            </div>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {historyOpen && (
            <div className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[2px] lg:hidden" onClick={() => setHistoryOpen(false)}>
              <aside
                className="flex h-full w-[320px] max-w-[85vw] flex-col overflow-hidden border-r border-white/10 bg-[linear-gradient(180deg,rgba(64,84,104,0.99),rgba(44,61,78,0.98))] p-4 text-white shadow-2xl"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="flex items-center justify-between">
                  <div className="text-base font-semibold text-white">{copy.history}</div>
                  <button
                    type="button"
                    onClick={() => setHistoryOpen(false)}
                    className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/15 text-white transition hover:bg-white/10"
                    aria-label="Close chat history"
                  >
                    <XMarkIcon className="h-5 w-5" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleCreateConversation}
                  className="mt-4 w-full rounded-[22px] border border-[#ffd4ca]/45 bg-[#FFB7B2] px-4 py-4 text-left text-[#17385c] shadow-[0_14px_36px_rgba(17,44,75,0.16)] transition hover:-translate-y-0.5 hover:bg-[#ffc3bd] hover:shadow-[0_18px_40px_rgba(17,44,75,0.2)]"
                >
                  <div className="flex items-start gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#17385c] text-white shadow-sm">
                      <PlusIcon className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">{copy.newChat}</div>
                      <div className="mt-1 text-xs leading-5 text-[#17385c]/75">{copy.newChatHint}</div>
                    </div>
                  </div>
                </button>
                <div className="mt-4 flex-1 overflow-y-auto pr-1">
                  {conversations.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-white/15 px-4 py-5 text-sm text-white/70">
                      {copy.emptyHistory}
                    </div>
                  ) : (
                    <ConversationTabs
                      conversations={conversations}
                      activeConversationId={activeConversationId}
                      language={chatLanguage}
                      onSelect={(conversation) => {
                        trackFeatureUsed('conversation_selected', {
                          selected_conversation_id: conversation.id,
                          selection_surface: 'mobile_history',
                        });
                        setActiveConversationId(conversation.id);
                        setMode('text');
                        setHistoryOpen(false);
                      }}
                    />
                  )}
                </div>
                <div className="mt-4 space-y-3 border-t border-white/12 pt-4">
                  <button
                    type="button"
                    onClick={() => {
                      setHistoryOpen(false);
                      openWaitlistModal();
                    }}
                    className="w-full rounded-[22px] border border-[#ffd4ca]/35 bg-[rgba(255,183,178,0.16)] px-4 py-4 text-left text-white shadow-[0_12px_28px_rgba(17,44,75,0.12)] transition hover:-translate-y-0.5 hover:border-[#ffd4ca]/55 hover:bg-[rgba(255,183,178,0.22)]"
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#FFB7B2] text-[#17385c] shadow-sm">
                        <DevicePhoneMobileIcon className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-semibold">{copy.waitlistCta}</div>
                        <div className="mt-1 text-xs leading-5 text-white/72">{copy.waitlistHint}</div>
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setHistoryOpen(false);
                      openContactModal();
                    }}
                    className="w-full rounded-[22px] border border-white/15 bg-white/8 px-4 py-4 text-left text-white shadow-[0_12px_28px_rgba(17,44,75,0.12)] transition hover:-translate-y-0.5 hover:border-white/25 hover:bg-white/12"
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white/12 text-white shadow-sm">
                        <EnvelopeIcon className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-semibold">{copy.contactUs}</div>
                        <div className="mt-1 text-xs leading-5 text-white/72">{copy.contactUsHint}</div>
                      </div>
                    </div>
                  </button>
                </div>
              </aside>
            </div>
          )}

          {!sidebarCollapsed && (
            <aside className="hidden w-[320px] shrink-0 border-r border-white/10 bg-[linear-gradient(180deg,rgba(66,87,108,0.95),rgba(45,63,80,0.94))] p-6 text-white backdrop-blur-xl lg:flex lg:flex-col lg:overflow-hidden">
              <button
                type="button"
                onClick={handleCreateConversation}
                className="w-full rounded-[22px] border border-[#ffd4ca]/45 bg-[#FFB7B2] px-4 py-4 text-left text-[#17385c] shadow-[0_14px_36px_rgba(17,44,75,0.16)] transition hover:-translate-y-0.5 hover:bg-[#ffc3bd] hover:shadow-[0_18px_40px_rgba(17,44,75,0.2)]"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#17385c] text-white shadow-sm">
                    <PlusIcon className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">{copy.newChat}</div>
                    <div className="mt-1 text-xs leading-5 text-[#17385c]/75">{copy.newChatHint}</div>
                  </div>
                </div>
              </button>
              <div className="mt-6 text-xs font-semibold uppercase tracking-[0.22em] text-white/60">
                {copy.history}
              </div>
              <div className="mt-3 flex-1 overflow-y-auto pr-1">
                {conversations.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-white/15 px-4 py-5 text-sm text-white/70">
                    {copy.emptyHistory}
                  </div>
                ) : (
                  <ConversationTabs
                    conversations={conversations}
                    activeConversationId={activeConversationId}
                    language={chatLanguage}
                    onSelect={(conversation) => {
                      trackFeatureUsed('conversation_selected', {
                        selected_conversation_id: conversation.id,
                        selection_surface: 'desktop_history',
                      });
                      setActiveConversationId(conversation.id);
                      setMode('text');
                    }}
                  />
                )}
              </div>
              <div className="mt-4 space-y-3 border-t border-white/12 pt-4">
                <button
                  type="button"
                  onClick={openWaitlistModal}
                  className="w-full rounded-[22px] border border-[#ffd4ca]/35 bg-[rgba(255,183,178,0.16)] px-4 py-4 text-left text-white shadow-[0_12px_28px_rgba(17,44,75,0.12)] transition hover:-translate-y-0.5 hover:border-[#ffd4ca]/55 hover:bg-[rgba(255,183,178,0.22)]"
                >
                  <div className="flex items-start gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#FFB7B2] text-[#17385c] shadow-sm">
                      <DevicePhoneMobileIcon className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">{copy.waitlistCta}</div>
                      <div className="mt-1 text-xs leading-5 text-white/72">{copy.waitlistHint}</div>
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={openContactModal}
                  className="w-full rounded-[22px] border border-white/15 bg-white/8 px-4 py-4 text-left text-white shadow-[0_12px_28px_rgba(17,44,75,0.12)] transition hover:-translate-y-0.5 hover:border-white/25 hover:bg-white/12"
                >
                  <div className="flex items-start gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white/12 text-white shadow-sm">
                      <EnvelopeIcon className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">{copy.contactUs}</div>
                      <div className="mt-1 text-xs leading-5 text-white/72">{copy.contactUsHint}</div>
                    </div>
                  </div>
                </button>
              </div>
            </aside>
          )}

          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {mode === 'text' ? (
              <>
                <div className={`mx-auto flex w-full ${contentMaxWidthClass} min-h-0 flex-1 flex-col px-4 pt-6 sm:px-6 lg:px-8`}>
                  <div className="mb-6 text-center lg:hidden">
                    <p className="mx-auto max-w-2xl text-sm text-[var(--fg-muted)]">{copy.subtitle}</p>
                  </div>

                  <div className="flex-1 overflow-hidden rounded-[32px] border border-white/60 bg-white/76 shadow-[0_18px_60px_rgba(70,70,70,0.08)] backdrop-blur-xl">
                    <div
                      className="flex h-full flex-col overflow-y-auto px-4 py-6 sm:px-8"
                      data-chat-sensitive="true"
                    >
                      {error && (
                        <div className="mb-4 rounded-2xl border border-[rgba(253,182,170,0.35)] bg-[rgba(253,182,170,0.14)] px-4 py-3 text-sm text-[#8a594f]">
                          {error}
                        </div>
                      )}

                      {activeConversation?.messages.map((message) => (
                        <div
                          key={message.id}
                          className={`mb-5 flex ${message.role === 'user' ? 'justify-end' : message.role === 'system' ? 'justify-center' : 'justify-start'}`}
                        >
                          {message.role === 'system' ? (
                            <div className="rounded-full border border-[var(--border)] bg-white px-4 py-2 text-xs font-medium text-[var(--fg-muted)]">
                              {message.displayText}
                            </div>
                          ) : message.role === 'assistant' ? (
                            <div className="w-full max-w-3xl rounded-[28px] border border-white/70 bg-white px-5 py-5 shadow-sm">
                              <div className="flex items-start gap-4">
                                <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--brand-accent)]/30 bg-[rgba(253,182,170,0.12)]">
                                  <img src="/heather-avatar.png" alt="Heather" className="h-full w-full scale-[1.24] object-cover" />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center justify-between gap-3">
                                    <div>
                                      <div className="font-semibold text-[var(--mc-ink)]">{copy.brand}</div>
                                      <div className="text-xs text-[var(--fg-muted)]">{formatTime(message.timestamp)}</div>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => void handleReadAloud(message)}
                                      className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border)] bg-white text-[#D2553F] transition hover:-translate-y-0.5 hover:shadow-sm"
                                      aria-label={playingNarrationId === message.id ? copy.stopSpeaking : copy.speak}
                                    >
                                      {ttsLoadingId === message.id ? (
                                        <ArrowPathIcon className="h-5 w-5 animate-spin" />
                                      ) : playingNarrationId === message.id ? (
                                        <StopCircleIcon className="h-5 w-5" />
                                      ) : (
                                        <SpeakerWaveIcon className="h-5 w-5" />
                                      )}
                                    </button>
                                  </div>

                                  <div className="mt-4 whitespace-pre-wrap text-[15px] leading-7 text-[var(--mc-ink)]">
                                    <TypewriterText
                                      text={message.displayText}
                                      shouldAnimate={
                                        latestAssistantMessage?.id === message.id &&
                                        !revealedMessageIdsRef.current.has(message.id)
                                      }
                                      onComplete={() => {
                                        revealedMessageIdsRef.current.add(message.id);
                                      }}
                                    />
                                  </div>

                                  {typeof message.latencyMs === 'number' && (
                                    <div className="mt-3 inline-flex items-center rounded-full bg-[rgba(175,207,241,0.16)] px-3 py-1 text-xs font-medium text-[#2f6da7]">
                                      {Math.max(0, Math.round(message.latencyMs))} ms
                                    </div>
                                  )}

                                  {showQuickQuestions &&
                                    latestAssistantMessage?.id === message.id &&
                                    (message.followupsDisplay?.length || 0) > 0 && (
                                      <div className="mt-5 rounded-[24px] border border-[rgba(175,207,241,0.22)] bg-[rgba(175,207,241,0.12)] p-4">
                                        <button
                                          type="button"
                                          onClick={() => setQuickQuestionsOpen((previous) => !previous)}
                                          className="flex w-full items-center justify-between text-left"
                                        >
                                          <div className="flex items-center gap-3 text-[var(--mc-ink)]">
                                            <ChatBubbleLeftRightIcon className="h-5 w-5 text-[var(--brand-primary)]" />
                                            <span className="font-semibold">{copy.quickQuestions}</span>
                                          </div>
                                          <ChevronDownIcon className={`h-5 w-5 text-[var(--fg-muted)] transition ${quickQuestionsOpen ? '' : '-rotate-90'}`} />
                                        </button>
                                        {quickQuestionsOpen && (
                                          <div className="mt-4 space-y-3">
                                            {message.followupsDisplay?.map((followup, followupIndex) => (
                                              <button
                                                key={`${message.id}-${followupIndex}`}
                                                type="button"
                                                onClick={() =>
                                                  sendQuestion(
                                                    message.followupsCanonical?.[followupIndex] || followup,
                                                    'quick_question'
                                                  )
                                                }
                                                className="flex w-full items-center gap-3 rounded-2xl border border-white/80 bg-white px-4 py-3 text-left text-sm font-medium text-[var(--mc-ink)] shadow-sm transition hover:-translate-y-0.5 hover:border-[var(--brand-primary)]/35 hover:shadow-md"
                                              >
                                                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[rgba(175,207,241,0.18)] text-[var(--brand-primary)]">?</div>
                                                <span>{followup}</span>
                                              </button>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="flex max-w-2xl items-end gap-3">
                              <div
                                className="min-w-0 rounded-[26px] border border-[rgba(175,207,241,0.55)] bg-[rgba(175,207,241,0.32)] px-5 py-4 text-[#17385c] shadow-sm"
                                style={{
                                  boxShadow: '0 10px 28px rgba(17,44,75,0.08)',
                                }}
                              >
                                <div className="mb-2 text-right text-xs font-semibold uppercase tracking-[0.18em] text-[#17385c]/70">
                                  {copy.selfLabel}
                                </div>
                                <div className="whitespace-pre-wrap text-[15px] leading-7">{message.displayText}</div>
                                <div className="mt-2 text-right text-xs font-medium text-[#17385c]/70">
                                  {formatTime(message.timestamp)}
                                </div>
                              </div>
                              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#112c4b] text-sm font-semibold text-white shadow-sm">
                                {copy.selfLabel}
                              </div>
                            </div>
                          )}
                        </div>
                      ))}

                      <div ref={messagesEndRef} />
                    </div>
                  </div>
                </div>

                <div className="border-t border-white/70 bg-white/88 backdrop-blur-xl">
                  <div className={`mx-auto flex ${contentMaxWidthClass} flex-col gap-3 px-4 pb-4 pt-4 sm:px-6 lg:px-8`}>
                    <div className="flex items-center justify-between gap-3 text-xs font-medium text-[var(--fg-muted)]">
                      {connectionLabel && (
                        <div className={`inline-flex rounded-full px-3 py-1 ${usingHttpFallback ? 'bg-[rgba(253,182,170,0.16)] text-[#8a594f]' : 'bg-[rgba(175,207,241,0.18)] text-[#2f6da7]'}`}>
                          {connectionLabel}
                        </div>
                      )}
                      <div>{isTranslating ? copy.translateLoading : copy.disclaimer}</div>
                    </div>
                    <form onSubmit={handleSubmit} className="flex items-center gap-3">
                      <div className="flex min-h-[68px] min-w-0 flex-1 items-center gap-3 rounded-[28px] border border-[rgba(175,207,241,0.4)] bg-white px-4 shadow-[0_10px_35px_rgba(70,70,70,0.07)] transition focus-within:border-[#4E7BA6] focus-within:ring-4 focus-within:ring-[#A7CFF2]/30">
                        <button
                          type="button"
                          onClick={toggleDictation}
                          disabled={isConversationEnded}
                          className={`inline-flex h-11 w-11 items-center justify-center rounded-full transition ${isDictating ? 'bg-[rgba(253,182,170,0.18)] text-[#D2553F]' : 'text-[var(--fg-muted)] hover:bg-slate-50'}`}
                          aria-label={copy.startListening}
                        >
                          <MicrophoneIcon className="h-5 w-5" />
                        </button>
                        <input
                          value={inputText}
                          onChange={(event) => setInputText(event.target.value)}
                          placeholder={copy.inputPlaceholder}
                          disabled={isConversationEnded}
                          className="h-12 min-w-0 flex-1 border-0 bg-transparent text-base text-[var(--mc-ink)] placeholder:text-slate-400 focus:shadow-none focus:outline-none"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={!inputText.trim() || !isConnected || isConversationEnded}
                        className="inline-flex h-[68px] items-center gap-2 rounded-[24px] bg-[#D2553F] px-6 text-base font-medium text-white shadow-sm transition-colors hover:bg-[#B9452F] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <PaperAirplaneIcon className="h-5 w-5" style={{ transform: 'rotate(-45deg)' }} />
                        {copy.send}
                      </button>
                    </form>
                  </div>
                </div>
              </>
            ) : (
              <div className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-6 py-10 text-center">
                <div className="absolute inset-x-0 top-0 h-64 bg-[radial-gradient(circle_at_top,rgba(175,207,241,0.28),rgba(255,255,255,0)_70%)]" />
                <button
                  type="button"
                  onClick={() => setMode('text')}
                  className="absolute left-4 top-4 inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-white/92 px-4 py-2 text-sm font-medium text-[var(--mc-ink)] shadow-sm transition hover:-translate-y-0.5 hover:shadow-md sm:left-6 sm:top-6"
                >
                  <ChevronLeftIcon className="h-4 w-4" />
                  {copy.backToText}
                </button>

                <div className="relative z-10 max-w-3xl">
                  <div className="text-xs font-semibold uppercase tracking-[0.22em] text-[var(--fg-muted)]">
                    {copy.brand}
                  </div>
                  <h1 className="mt-3 text-4xl font-semibold text-[var(--mc-ink)] sm:text-5xl">
                    {copy.voiceMode}
                  </h1>
                  <p className="mt-3 text-sm text-[var(--fg-muted)] sm:text-base">
                    {usingHttpFallback ? copy.voiceUnavailable : copy.voiceHint}
                  </p>
                </div>

                <div className="relative z-10 mt-12">
                  <button
                    type="button"
                    onClick={handleVoiceOrbPress}
                    disabled={usingHttpFallback || isConversationEnded}
                    className="group rounded-full transition focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                    aria-label={
                      usingHttpFallback
                        ? copy.voiceUnavailable
                        : isRecording
                          ? copy.stopListening
                          : isVoiceKickoffPending
                            ? copy.liveConnecting
                            : copy.startListening
                    }
                  >
                    <div className="transition duration-200 group-hover:scale-[1.02] group-active:scale-[0.98]">
                      <HeatherVoiceOrb logoSrc="/brand/medcomm-mark.png" status={voiceOrbStatus} />
                    </div>
                  </button>
                </div>

                <div
                  className="relative z-10 mt-10 min-h-[90px] w-full max-w-2xl rounded-[28px] border border-white/70 bg-white/82 px-6 py-5 text-left text-[15px] leading-7 text-[var(--mc-ink)] shadow-[0_18px_60px_rgba(70,70,70,0.09)] backdrop-blur-xl"
                  data-chat-sensitive="true"
                >
                  {liveAssistantCaption ||
                    (isVoiceKickoffPending ? copy.liveConnecting : latestAssistantMessage?.displayText) ||
                    copy.voiceHint}
                </div>

                <div className="relative z-10 mt-10 flex flex-wrap items-center justify-center gap-3 rounded-full border border-white/70 bg-white/88 px-4 py-3 shadow-sm backdrop-blur-xl">
                  <button
                    type="button"
                    onClick={toggleRecording}
                    disabled={usingHttpFallback || isConversationEnded}
                    className={`inline-flex items-center gap-2 rounded-full px-5 py-3 text-sm font-semibold transition ${isRecording ? 'bg-[rgba(253,182,170,0.18)] text-[#8a594f]' : 'bg-[rgba(175,207,241,0.18)] text-[#2f6da7]'} disabled:cursor-not-allowed disabled:opacity-40`}
                  >
                    <MicrophoneIcon className="h-5 w-5" />
                    {isRecording ? copy.stopListening : copy.startListening}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const context = getAnalyticsContext();
                      if (context.conversationId) {
                        const metrics = ensureAnalyticsConversationMetrics(context.conversationId);
                        metrics.lastInteractionAt = Date.now();
                        metrics.interruptions += 1;
                      }
                      trackFeatureUsed('interrupt_requested');
                      clientRef.current?.interrupt();
                      stopAudioPlayback();
                    }}
                    disabled={isConversationEnded}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-white px-5 py-3 text-sm font-semibold text-[var(--mc-ink)] transition hover:-translate-y-0.5 hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <StopCircleIcon className="h-5 w-5" />
                    {copy.interrupt}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('text')}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-white px-5 py-3 text-sm font-semibold text-[var(--mc-ink)] transition hover:-translate-y-0.5 hover:shadow-sm"
                  >
                    <ChatBubbleLeftRightIcon className="h-5 w-5" />
                    {copy.textMode}
                  </button>
                </div>

                {(usingHttpFallback || isRecording || connectionLabel) && (
                  <div className={`relative z-10 mt-6 inline-flex rounded-full px-3 py-1 text-xs font-semibold ${usingHttpFallback ? 'bg-[rgba(253,182,170,0.18)] text-[#8a594f]' : 'bg-[rgba(175,207,241,0.18)] text-[#2f6da7]'}`}>
                    {usingHttpFallback ? copy.voiceUnavailable : isRecording ? copy.listening : connectionLabel}
                  </div>
                )}
              </div>
            )}
          </main>
        </div>

        {waitlistModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(31,43,55,0.45)] px-4 py-8 backdrop-blur-[2px]"
            onClick={closeWaitlistModal}
          >
            <div
              className="w-full max-w-xl rounded-[32px] border border-[#e4ebf3] bg-white p-6 shadow-[0_24px_80px_rgba(17,44,75,0.18)] sm:p-7"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-[0.2em] text-[#6e86a0]">
                    {copy.waitlistCta}
                  </div>
                  <h2 className="mt-2 text-2xl font-semibold text-[var(--mc-ink)]">
                    {copy.waitlistTitle}
                  </h2>
                  <p className="mt-2 text-sm leading-6 text-[var(--fg-muted)]">
                    {copy.waitlistSubtitle}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeWaitlistModal}
                  className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] text-[var(--fg-muted)] transition hover:bg-slate-50"
                  aria-label={copy.waitlistCancel}
                >
                  <XMarkIcon className="h-5 w-5" />
                </button>
              </div>

              <form onSubmit={handleWaitlistSubmit} className="mt-6 space-y-4">
                {waitlistError && (
                  <div className="rounded-2xl border border-[rgba(253,182,170,0.35)] bg-[rgba(253,182,170,0.14)] px-4 py-3 text-sm text-[#8a594f]">
                    {waitlistError}
                  </div>
                )}
                {waitlistSuccess && (
                  <div className="rounded-2xl border border-[rgba(175,207,241,0.35)] bg-[rgba(175,207,241,0.18)] px-4 py-3 text-sm text-[#2f6da7]">
                    {waitlistSuccess}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.waitlistName}</div>
                    <input
                      value={waitlistName}
                      onChange={(event) => setWaitlistName(event.target.value)}
                      className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                    />
                  </label>
                  <label className="block">
                    <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.waitlistEmail}</div>
                    <input
                      type="email"
                      value={waitlistEmail}
                      onChange={(event) => setWaitlistEmail(event.target.value)}
                      className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                    />
                  </label>
                </div>

                <label className="block">
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.waitlistPhone}</div>
                  <input
                    type="tel"
                    value={waitlistPhone}
                    onChange={(event) => setWaitlistPhone(event.target.value)}
                    className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                  />
                </label>

                <label className="block">
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.waitlistFeedback}</div>
                  <textarea
                    value={waitlistFeedback}
                    onChange={(event) => setWaitlistFeedback(event.target.value)}
                    rows={5}
                    placeholder={copy.waitlistFeedbackPlaceholder}
                    className="w-full rounded-[24px] border border-[var(--border)] bg-white px-4 py-3 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                  />
                </label>

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={closeWaitlistModal}
                    disabled={isSubmittingWaitlist}
                    className="inline-flex h-12 items-center rounded-full border border-[var(--border)] bg-white px-5 text-sm font-medium text-[var(--mc-ink)] transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {copy.waitlistCancel}
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingWaitlist || !waitlistEmail.trim()}
                    className="inline-flex h-12 items-center rounded-full bg-[#D2553F] px-5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#B9452F] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isSubmittingWaitlist ? copy.waitlistSubmitting : copy.waitlistSubmit}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {contactModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(31,43,55,0.45)] px-4 py-8 backdrop-blur-[2px]"
            onClick={closeContactModal}
          >
            <div
              className="w-full max-w-xl rounded-[32px] border border-[#e4ebf3] bg-white p-6 shadow-[0_24px_80px_rgba(17,44,75,0.18)] sm:p-7"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-[0.2em] text-[#6e86a0]">
                    {copy.contactUs}
                  </div>
                  <h2 className="mt-2 text-2xl font-semibold text-[var(--mc-ink)]">
                    {copy.contactTitle}
                  </h2>
                  <p className="mt-2 text-sm leading-6 text-[var(--fg-muted)]">
                    {copy.contactSubtitle}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeContactModal}
                  className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] text-[var(--fg-muted)] transition hover:bg-slate-50"
                  aria-label={copy.contactCancel}
                >
                  <XMarkIcon className="h-5 w-5" />
                </button>
              </div>

              <form onSubmit={handleContactSubmit} className="mt-6 space-y-4">
                {contactError && (
                  <div className="rounded-2xl border border-[rgba(253,182,170,0.35)] bg-[rgba(253,182,170,0.14)] px-4 py-3 text-sm text-[#8a594f]">
                    {contactError}
                  </div>
                )}
                {contactSuccess && (
                  <div className="rounded-2xl border border-[rgba(175,207,241,0.35)] bg-[rgba(175,207,241,0.18)] px-4 py-3 text-sm text-[#2f6da7]">
                    {contactSuccess}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.contactName}</div>
                    <input
                      value={contactName}
                      onChange={(event) => setContactName(event.target.value)}
                      className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                    />
                  </label>
                  <label className="block">
                    <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.contactEmail}</div>
                    <input
                      type="email"
                      value={contactEmail}
                      onChange={(event) => setContactEmail(event.target.value)}
                      className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                    />
                  </label>
                </div>

                <label className="block">
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.contactMessage}</div>
                  <textarea
                    value={contactMessage}
                    onChange={(event) => setContactMessage(event.target.value)}
                    rows={6}
                    placeholder={copy.contactMessagePlaceholder}
                    className="w-full rounded-[24px] border border-[var(--border)] bg-white px-4 py-3 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                  />
                </label>

                <div>
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.contactRating}</div>
                  <div className="flex items-center gap-2">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        type="button"
                        onClick={() => setContactStars((current) => (current === star ? 0 : star))}
                        className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-white transition hover:border-[#FFB7B2] hover:bg-[#fff4f1]"
                        aria-label={`Rate ${star} star${star === 1 ? '' : 's'}`}
                      >
                        <StarSolidIcon
                          className={`h-6 w-6 ${star <= contactStars ? 'text-[#F27F68]' : 'text-slate-300'}`}
                        />
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={closeContactModal}
                    disabled={isSendingContact}
                    className="inline-flex h-12 items-center rounded-full border border-[var(--border)] bg-white px-5 text-sm font-medium text-[var(--mc-ink)] transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {copy.contactCancel}
                  </button>
                  <button
                    type="submit"
                    disabled={isSendingContact || !contactMessage.trim()}
                    className="inline-flex h-12 items-center rounded-full bg-[#D2553F] px-5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#B9452F] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isSendingContact ? copy.contactSending : copy.contactSend}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {accountModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(31,43,55,0.45)] px-4 py-8 backdrop-blur-[2px]"
            onClick={closeAccountModal}
          >
            <div
              className="w-full max-w-md rounded-[32px] border border-[#e4ebf3] bg-white p-6 shadow-[0_24px_80px_rgba(17,44,75,0.18)] sm:p-7"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-[0.2em] text-[#6e86a0]">
                    {copy.profile}
                  </div>
                  <h2 className="mt-2 text-2xl font-semibold text-[var(--mc-ink)]">
                    {copy.createAccount}
                  </h2>
                  <p className="mt-2 text-sm leading-6 text-[var(--fg-muted)]">
                    {copy.createAccountSubtitle}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeAccountModal}
                  className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] text-[var(--fg-muted)] transition hover:bg-slate-50"
                  aria-label={copy.accountCancel}
                >
                  <XMarkIcon className="h-5 w-5" />
                </button>
              </div>

              <form onSubmit={handleAccountSubmit} className="mt-6 space-y-4">
                {accountError && (
                  <div className="rounded-2xl border border-[rgba(253,182,170,0.35)] bg-[rgba(253,182,170,0.14)] px-4 py-3 text-sm text-[#8a594f]">
                    {accountError}
                  </div>
                )}
                {accountSuccess && (
                  <div className="rounded-2xl border border-[rgba(175,207,241,0.35)] bg-[rgba(175,207,241,0.18)] px-4 py-3 text-sm text-[#2f6da7]">
                    {accountSuccess}
                  </div>
                )}

                <label className="block">
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.accountName}</div>
                  <input
                    value={accountName}
                    onChange={(event) => setAccountName(event.target.value)}
                    autoComplete="name"
                    className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                  />
                </label>

                <label className="block">
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.accountEmail}</div>
                  <input
                    type="email"
                    value={accountEmail}
                    onChange={(event) => setAccountEmail(event.target.value)}
                    autoComplete="email"
                    className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                  />
                </label>

                <label className="block">
                  <div className="mb-2 text-sm font-medium text-[var(--mc-ink)]">{copy.accountPassword}</div>
                  <PasswordInput
                    value={accountPassword}
                    onChange={(event) => setAccountPassword(event.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    className="h-12 w-full rounded-2xl border border-[var(--border)] bg-white px-4 text-[var(--mc-ink)] outline-none transition focus:border-[var(--brand-primary)]/45"
                  />
                  <div className="mt-1 text-xs text-[var(--fg-muted)]">{copy.accountPasswordHint}</div>
                </label>

                <label className="flex items-start gap-3 text-sm text-[var(--mc-ink)]">
                  <input
                    type="checkbox"
                    checked={accountTermsAccepted}
                    onChange={(event) => setAccountTermsAccepted(event.target.checked)}
                    className="mt-1 h-4 w-4 rounded border-[var(--border)] text-[#F27F68] focus:ring-[#F27F68]"
                  />
                  <span className="leading-5">{copy.accountTerms}</span>
                </label>

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={closeAccountModal}
                    disabled={isSubmittingAccount}
                    className="inline-flex h-12 items-center rounded-full border border-[var(--border)] bg-white px-5 text-sm font-medium text-[var(--mc-ink)] transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {copy.accountCancel}
                  </button>
                  <button
                    type="submit"
                    disabled={
                      isSubmittingAccount ||
                      !accountName.trim() ||
                      !accountEmail.trim() ||
                      !accountPassword ||
                      !accountTermsAccepted
                    }
                    className="inline-flex h-12 items-center rounded-full bg-[#D2553F] px-5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#B9452F] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isSubmittingAccount ? copy.accountSubmitting : copy.accountSubmit}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
