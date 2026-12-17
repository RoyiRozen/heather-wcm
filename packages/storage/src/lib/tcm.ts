import type { EscalationRules, TcmProtocolRules } from '../schema';

export interface ResolvedTcmProtocolRules {
  enabled: boolean;
  contactWindowBusinessDays: number;
  qualifyingAttemptThreshold: number;
  qualifyingChannels: Array<'call' | 'sms'>;
  excludeFederalHolidays: boolean;
}

const DEFAULT_TCM_RULES: Omit<ResolvedTcmProtocolRules, 'enabled'> = {
  contactWindowBusinessDays: 2,
  qualifyingAttemptThreshold: 2,
  qualifyingChannels: ['call'],
  excludeFederalHolidays: true,
};

const NO_CONTACT_OUTCOMES = new Set(['no_answer', 'busy', 'failed', 'voicemail']);

export function getTcmProtocolRules(
  rules?: EscalationRules | null
): ResolvedTcmProtocolRules | null {
  const raw = normalizeTcmRules(rules?.tcm);
  if (!raw?.enabled) {
    return null;
  }

  return {
    enabled: true,
    contactWindowBusinessDays: raw.contactWindowBusinessDays,
    qualifyingAttemptThreshold: raw.qualifyingAttemptThreshold,
    qualifyingChannels: raw.qualifyingChannels,
    excludeFederalHolidays: raw.excludeFederalHolidays,
  };
}

export function isTcmProtocol(rules?: EscalationRules | null): boolean {
  return Boolean(getTcmProtocolRules(rules));
}

export function isTcmQualifyingChannel(
  channel?: string | null,
  config?: ResolvedTcmProtocolRules | null
): channel is 'call' | 'sms' {
  if (!channel || !config) {
    return false;
  }

  return config.qualifyingChannels.includes(channel as 'call' | 'sms');
}

export function isTcmNoContactOutcome(outcome?: string | null): boolean {
  return Boolean(outcome && NO_CONTACT_OUTCOMES.has(outcome));
}

function normalizeTcmRules(
  raw?: TcmProtocolRules | null
): (ResolvedTcmProtocolRules & { enabled: boolean }) | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const qualifyingChannels = Array.isArray(raw.qualifyingChannels)
    ? raw.qualifyingChannels.filter(
        (channel): channel is 'call' | 'sms' => channel === 'call' || channel === 'sms'
      )
    : DEFAULT_TCM_RULES.qualifyingChannels;

  return {
    enabled: raw.enabled === true,
    contactWindowBusinessDays:
      Number.isFinite(raw.contactWindowBusinessDays) && Number(raw.contactWindowBusinessDays) > 0
        ? Number(raw.contactWindowBusinessDays)
        : DEFAULT_TCM_RULES.contactWindowBusinessDays,
    qualifyingAttemptThreshold:
      Number.isFinite(raw.qualifyingAttemptThreshold) && Number(raw.qualifyingAttemptThreshold) > 0
        ? Number(raw.qualifyingAttemptThreshold)
        : DEFAULT_TCM_RULES.qualifyingAttemptThreshold,
    qualifyingChannels:
      qualifyingChannels.length > 0 ? qualifyingChannels : DEFAULT_TCM_RULES.qualifyingChannels,
    excludeFederalHolidays:
      typeof raw.excludeFederalHolidays === 'boolean'
        ? raw.excludeFederalHolidays
        : DEFAULT_TCM_RULES.excludeFederalHolidays,
  };
}
