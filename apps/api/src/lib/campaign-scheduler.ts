import { CampaignStep } from '../../../../packages/storage/src/db';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('campaign-scheduler');

export type RecurrenceOption = 'daily' | 'twice_weekly' | 'weekly';

export type CampaignPresetId = 'daily_check_in' | 'medication_support' | 'voice_follow_up';

type PatientContext = {
  firstName?: string | null;
  primaryConcern?: string | null;
  medicationSummary?: string | null;
  recentEvent?: string | null;
};

type PresetDefinition = {
  id: CampaignPresetId;
  label: string;
  channel: CampaignStep['type'];
  defaultTimeOfDay: string;
  topic: string;
  buildMessage: (ctx?: PatientContext) => string;
};

const recurrenceDelays: Record<RecurrenceOption, number[]> = {
  daily: [0, 1, 2, 3, 4],
  twice_weekly: [0, 3, 7, 10],
  weekly: [0, 7, 14, 21],
};

export const presetDefinitions: Record<CampaignPresetId, PresetDefinition> = {
  daily_check_in: {
    id: 'daily_check_in',
    label: 'Daily check-in',
    channel: 'sms',
    defaultTimeOfDay: '09:00',
    topic: 'wellbeing_check',
    buildMessage: (ctx) =>
      `Check in with ${ctx?.firstName || 'the patient'} about symptoms, mood, and concerns${
        ctx?.recentEvent ? `. Recent event: ${ctx.recentEvent}` : ''
      }.`,
  },
  medication_support: {
    id: 'medication_support',
    label: 'Medication support',
    channel: 'sms',
    defaultTimeOfDay: '08:00',
    topic: 'medication',
    buildMessage: (ctx) =>
      `Medication reminder for ${ctx?.firstName || 'the patient'}. Confirm today’s doses and ask about barriers${
        ctx?.medicationSummary ? ` (${ctx.medicationSummary})` : ''
      }.`,
  },
  voice_follow_up: {
    id: 'voice_follow_up',
    label: 'Voice follow-up',
    channel: 'call',
    defaultTimeOfDay: '17:00',
    topic: 'follow_up',
    buildMessage: (ctx) =>
      `Voice follow-up to gather updates, symptoms, and needs for ${ctx?.firstName || 'the patient'}${
        ctx?.primaryConcern ? ` focusing on ${ctx.primaryConcern}` : ''
      }.`,
  },
};

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function applyTimeOfDay(base: Date, timeOfDay?: string | null): Date {
  if (!timeOfDay) return base;

  const parsed = timeOfDay.trim().toUpperCase();
  const match = parsed.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/);
  if (!match) {
    logger.warn('Unable to parse timeOfDay, leaving as-is', { timeOfDay });
    return base;
  }

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const meridiem = match[3];

  if (meridiem === 'PM' && hours < 12) {
    hours += 12;
  } else if (meridiem === 'AM' && hours === 12) {
    hours = 0;
  }

  const adjusted = new Date(base);
  adjusted.setHours(hours, minutes, 0, 0);
  return adjusted;
}

export function listPresetSummaries() {
  return Object.values(presetDefinitions).map((preset) => ({
    id: preset.id,
    label: preset.label,
    channel: preset.channel,
    topic: preset.topic,
    defaultTimeOfDay: preset.defaultTimeOfDay,
  }));
}

export function buildPresetStepsFromContext(
  presetId: CampaignPresetId,
  recurrence: RecurrenceOption,
  context?: PatientContext
): CampaignStep[] {
  const preset = presetDefinitions[presetId];
  if (!preset) {
    logger.warn('Unknown preset requested', { presetId });
    return [];
  }

  const delays = recurrenceDelays[recurrence] || recurrenceDelays.weekly;

  return delays.map((delay, idx) => ({
    id: `${preset.id}-${recurrence}-${idx}`,
    stepOrder: idx,
    type: preset.channel,
    delayFromStart: delay,
    timeOfDay: preset.defaultTimeOfDay,
    timezoneAware: true,
    content: {
      topic: preset.topic,
      messageTemplate: preset.buildMessage(context),
    },
  })) as CampaignStep[];
}

export function buildScheduledInterventionsFromSteps(
  steps: CampaignStep[],
  startDate: Date
): Array<{
  stepId: string;
  type: CampaignStep['type'];
  scheduledAt: Date;
  status: 'pending';
  content: any;
  conditions?: any;
}> {
  return steps.map((step) => {
    const baseDate = addDays(startDate, step.delayFromStart || 0);
    const scheduledAt = applyTimeOfDay(baseDate, step.timeOfDay);

    return {
      stepId: step.id,
      type: step.type,
      scheduledAt,
      status: 'pending' as const,
      content: step.content,
      conditions: step.conditions || undefined,
    };
  });
}

export function mapDbStepToApi(step: CampaignStep) {
  return {
    id: step.id,
    campaignId: step.campaignId,
    stepOrder: step.stepOrder,
    type: step.type,
    timing: {
      delayFromStart: step.delayFromStart,
      timeOfDay: step.timeOfDay,
      timezoneAware: step.timezoneAware,
    },
    content: step.content,
    conditions: step.conditions,
    createdAt: step.createdAt,
  };
}

export function buildScheduledInterventionsFromPreset(
  presetId: CampaignPresetId,
  recurrence: RecurrenceOption,
  startDate: Date,
  context?: PatientContext
) {
  const steps = buildPresetStepsFromContext(presetId, recurrence, context);
  return buildScheduledInterventionsFromSteps(steps, startDate);
}
