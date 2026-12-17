import type { VoiceEscalationMode } from './voice-phase-config';

export type OpenAIRealtimeNoiseReduction = 'off' | 'near_field' | 'far_field';

function normalizeEscalationMode(value?: string | null): VoiceEscalationMode | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'triage_tool' || normalized === 'triage-tool' || normalized === 'triage') {
    return 'triage_tool';
  }
  if (
    normalized === 'assistant_tools' ||
    normalized === 'assistant-tools' ||
    normalized === 'direct' ||
    normalized === 'create_escalation'
  ) {
    return 'assistant_tools';
  }
  return undefined;
}

function normalizeNoiseReduction(value?: string | null): OpenAIRealtimeNoiseReduction | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'off' || normalized === 'none' || normalized === 'false' || normalized === '0') {
    return 'off';
  }
  if (normalized === 'near_field' || normalized === 'near-field' || normalized === 'near') {
    return 'near_field';
  }
  if (normalized === 'far_field' || normalized === 'far-field' || normalized === 'far') {
    return 'far_field';
  }
  return undefined;
}

export function resolveHeatherEscalationMode(options: {
  perSessionOverride?: string | null;
} = {}): VoiceEscalationMode {
  return (
    normalizeEscalationMode(options.perSessionOverride) ||
    normalizeEscalationMode(process.env.HEATHER_ESCALATION_MODE) ||
    'assistant_tools'
  );
}

export function resolveOpenAIRealtimeNoiseReduction(options: {
  perSessionOverride?: string | null;
} = {}): OpenAIRealtimeNoiseReduction {
  return (
    normalizeNoiseReduction(options.perSessionOverride) ||
    normalizeNoiseReduction(process.env.OPENAI_REALTIME_NOISE_REDUCTION) ||
    'far_field'
  );
}
