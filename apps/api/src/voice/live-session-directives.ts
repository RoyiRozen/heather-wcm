import type {
  RealtimeReasoningEffort,
  RealtimeVoiceStyle,
} from '../../../../packages/common/src/realtime-types';

/**
 * The per-turn prompt-shaping directives for a live voice session. Produced by
 * RealtimeVoiceServer.buildLiveSessionDirectives and applied to the realtime
 * session through session.update.
 */
export interface LiveSessionDirectives {
  instructions: string;
  tools: Array<{
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, any>;
  }>;
  reasoningEffort: RealtimeReasoningEffort;
  voiceStyle: RealtimeVoiceStyle;
  hasEscalationDirective: boolean;
}
