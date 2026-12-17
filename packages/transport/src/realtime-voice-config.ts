import { createLogger } from '../../common/src/logger';

const logger = createLogger('realtime-voice-config');

export type RealtimeVoiceProvider = 'openai';
export type RealtimeVoiceTransport = 'twilio' | 'web';
export type OpenAIRealtimeVoice =
  | 'alloy'
  | 'ash'
  | 'ballad'
  | 'cedar'
  | 'coral'
  | 'echo'
  | 'fable'
  | 'marin'
  | 'nova'
  | 'onyx'
  | 'sage'
  | 'shimmer'
  | 'verse';
export type OpenAIRealtimeAudioFormat = 'pcm16' | 'g711_ulaw' | 'g711_alaw';

export interface ResolvedRealtimeVoiceConfig {
  provider: RealtimeVoiceProvider;
  openai: {
    modalities: Array<'text' | 'audio'>;
    voice?: OpenAIRealtimeVoice;
    outputAudioFormat?: OpenAIRealtimeAudioFormat;
  };
}

// OpenAI recommends `marin` or `cedar` for best realtime audio quality.
const DEFAULT_OPENAI_VOICE: OpenAIRealtimeVoice = 'marin';
// GPT-Realtime drives the LLM brain (reasoning, preambles, tool calls) AND
// streams the final audio through OpenAI's native realtime voice
// (`marin` — see DEFAULT_OPENAI_VOICE).
const DEFAULT_REALTIME_VOICE_PROVIDER = 'openai';

export function getCartesiaApiKey(): string | undefined {
  return (
    process.env.CARTESIA_API_KEY?.trim() ||
    process.env.CARTIA_API_KEY?.trim() ||
    process.env.CARTSIA_API_KEY?.trim()
  );
}

export function resolveRealtimeVoiceConfig(
  transport: RealtimeVoiceTransport,
  _language: string = 'en',
  options: { provider?: RealtimeVoiceProvider } = {}
): ResolvedRealtimeVoiceConfig {
  const openaiVoice = (process.env.REALTIME_OPENAI_VOICE ||
    DEFAULT_OPENAI_VOICE) as OpenAIRealtimeVoice;
  const openaiOutputAudioFormat: OpenAIRealtimeAudioFormat =
    transport === 'twilio' ? 'g711_ulaw' : 'pcm16';
  const configuredProvider = (
    options.provider || process.env.REALTIME_VOICE_PROVIDER || DEFAULT_REALTIME_VOICE_PROVIDER
  )
    .trim()
    .toLowerCase();

  if (configuredProvider && configuredProvider !== 'openai') {
    logger.warn('Unknown realtime voice provider; defaulting to OpenAI native realtime voice', {
      configuredProvider,
      source: options.provider ? 'override' : 'REALTIME_VOICE_PROVIDER',
    });
  }

  return {
    provider: 'openai',
    openai: {
      modalities: ['text', 'audio'],
      voice: openaiVoice,
      outputAudioFormat: openaiOutputAudioFormat,
    },
  };
}
