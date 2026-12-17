/**
 * Auto-book/reschedule pending outreach calls when a patient confirms
 * availability over SMS or voice (via create_scheduled_appointment).
 */

import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { patientCampaignRepository } from '../../storage/src/repositories/patient-campaign-repository';
import { getDailyCallCapacity } from './daily-call-limit';
import { isPatientOutreachStopped } from '../../storage/src/lib/patient-outreach-stop';
import { createLogger } from '../../common/src/logger';
import {
  NEAR_TERM_CALLBACK_MAX_MS,
  scheduleNearTermOutboundCall,
} from '../../scheduler/src/near-term-patient-callback';

const logger = createLogger('outreach-call-booking');

const QUIET_HOURS_START = 8;
const QUIET_HOURS_END = 21;

export type AutoBookInput = {
  suggestedDate?: string | null;
  suggestedTime?: string | null;
  patientConfirmed?: boolean;
};

export type AutoBookResult = {
  booked: boolean;
  source?: 'protocol' | 'campaign' | 'near_term_timer';
  touchpointId?: string;
  scheduledAt?: string;
  nearTermTimerArmed?: boolean;
  reason?: string;
};

const NEAR_TERM_BOOKING_MS = NEAR_TERM_CALLBACK_MAX_MS;

/**
 * Parse relative delays such as "in 2 minutes" or "in an hour" from natural language.
 */
export function parseRelativeCallbackDelayMs(
  suggestedDate?: string | null,
  suggestedTime?: string | null
): number | null {
  const combined = [suggestedDate, suggestedTime]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .toLowerCase()
    .trim();

  if (!combined) return null;

  // Realtime transcription often spells small numbers out ("call me in five
  // minutes"), so accept worded counts in addition to digits and "a/an".
  const NUMBER_WORDS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
    nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
    fifteen: 15, twenty: 20, thirty: 30, forty: 40, sixty: 60,
  };
  const WORDS = Object.keys(NUMBER_WORDS).join('|');
  const resolveCount = (digits?: string, article?: string, word?: string): number | null => {
    if (digits) return parseInt(digits, 10);
    if (article) return 1;
    if (word && NUMBER_WORDS[word] != null) return NUMBER_WORDS[word];
    return null;
  };

  const minuteMatch = combined.match(
    new RegExp(`\\bin\\s+(?:(\\d+)|(a|an)|(${WORDS}))\\s*(?:minute|min|mins|minutes)\\b`)
  );
  if (minuteMatch) {
    const count = resolveCount(minuteMatch[1], minuteMatch[2], minuteMatch[3]);
    if (count != null && Number.isFinite(count) && count > 0) {
      return count * 60 * 1000;
    }
  }

  const hourMatch = combined.match(
    new RegExp(`\\bin\\s+(?:(\\d+)|(a|an)|(${WORDS}))\\s*(?:hour|hours|hr|hrs)\\b`)
  );
  if (hourMatch) {
    const count = resolveCount(hourMatch[1], hourMatch[2], hourMatch[3]);
    if (count != null && Number.isFinite(count) && count > 0) {
      return count * 60 * 60 * 1000;
    }
  }

  const dayMatch = combined.match(/\bin\s+(\d+)\s*days?\b/);
  if (dayMatch) {
    const count = parseInt(dayMatch[1], 10);
    if (Number.isFinite(count) && count > 0) {
      return count * 24 * 60 * 60 * 1000;
    }
  }

  if (/\bcouple\s+of\s+minutes\b/.test(combined) || /\bfew\s+minutes\b/.test(combined)) {
    return 3 * 60 * 1000;
  }

  return null;
}

export function parseSuggestedDate(dateStr: string | undefined | null): Date | null {
  if (!dateStr) return null;

  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const parsed = new Date(dateStr);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  const today = new Date();
  const lowered = dateStr.toLowerCase().trim();

  if (lowered === 'today') return today;
  if (lowered === 'tomorrow') {
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return tomorrow;
  }
  if (lowered.includes('next week')) {
    const nextWeek = new Date(today);
    nextWeek.setDate(nextWeek.getDate() + 7);
    return nextWeek;
  }

  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (let i = 0; i < dayNames.length; i++) {
    if (lowered.includes(dayNames[i])) {
      const targetDay = i;
      const currentDay = today.getDay();
      let daysUntil = targetDay - currentDay;
      if (daysUntil <= 0 || lowered.includes('next')) {
        daysUntil += 7;
      }
      const result = new Date(today);
      result.setDate(result.getDate() + daysUntil);
      return result;
    }
  }

  return null;
}

function applyTimePreference(base: Date, suggestedTime?: string | null): Date {
  const result = new Date(base);
  const lowered = (suggestedTime || '').toLowerCase().trim();

  if (!lowered || lowered === 'anytime') {
    result.setHours(10, 0, 0, 0);
    return result;
  }
  if (lowered.includes('morning')) {
    result.setHours(9, 0, 0, 0);
    return result;
  }
  if (lowered.includes('afternoon')) {
    result.setHours(14, 0, 0, 0);
    return result;
  }
  if (lowered.includes('evening')) {
    result.setHours(18, 0, 0, 0);
    return result;
  }

  const afterMatch = lowered.match(/after\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
  if (afterMatch) {
    let hours = parseInt(afterMatch[1], 10);
    const minutes = afterMatch[2] ? parseInt(afterMatch[2], 10) : 0;
    const meridiem = afterMatch[3];
    if (meridiem === 'pm' && hours < 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
    if (!meridiem && hours >= 1 && hours <= 6) hours += 12;
    result.setHours(hours, minutes, 0, 0);
    return result;
  }

  const clockMatch = lowered.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/);
  if (clockMatch) {
    let hours = parseInt(clockMatch[1], 10);
    const minutes = clockMatch[2] ? parseInt(clockMatch[2], 10) : 0;
    const meridiem = clockMatch[3];
    if (meridiem === 'pm' && hours < 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
    result.setHours(hours, minutes, 0, 0);
    return result;
  }

  const twentyFourMatch = lowered.match(/^(\d{1,2}):(\d{2})$/);
  if (twentyFourMatch) {
    result.setHours(parseInt(twentyFourMatch[1], 10), parseInt(twentyFourMatch[2], 10), 0, 0);
    return result;
  }

  result.setHours(10, 0, 0, 0);
  return result;
}

export function buildPreferredCallDateTime(input: AutoBookInput): Date | null {
  const relativeMs = parseRelativeCallbackDelayMs(input.suggestedDate, input.suggestedTime);
  if (relativeMs !== null) {
    const target = new Date(Date.now() + relativeMs);
    if (relativeMs <= NEAR_TERM_BOOKING_MS) {
      return target;
    }
    return applyQuietHours(target);
  }

  const baseDate = parseSuggestedDate(input.suggestedDate || undefined) || new Date();
  const withTime = applyTimePreference(baseDate, input.suggestedTime);

  if (withTime.getTime() <= Date.now()) {
    withTime.setDate(withTime.getDate() + 1);
  }

  return applyQuietHours(withTime);
}

function maybeArmNearTermCallbackTimer(patientId: string, scheduledAt: Date): boolean {
  const delayMs = scheduledAt.getTime() - Date.now();
  if (delayMs <= 0 || delayMs > NEAR_TERM_BOOKING_MS) {
    return false;
  }

  // On persistent hosts, the protocol/campaign scheduler is the source of truth.
  // Local dev and serverless cron paths do not keep an every-minute worker alive,
  // so arm the lightweight in-process timer for patient-requested near-term calls.
  if (process.env.ENABLE_BACKGROUND_SCHEDULER === 'true') {
    return false;
  }

  return scheduleNearTermOutboundCall({ patientId, runAt: scheduledAt });
}

/**
 * Book a patient-requested callback when no pending protocol/campaign touchpoint exists.
 */
export async function schedulePatientRequestedCallback(
  patientId: string,
  scheduledAt: Date
): Promise<AutoBookResult> {
  if (await isPatientOutreachStopped(patientId)) {
    return { booked: false, source: 'protocol', reason: 'patient_outreach_stopped' };
  }

  // A day holds at most MAX_CALLS_PER_DAY calls in total — the scheduled
  // check-in, its retries, and any callbacks. Refused rather than silently
  // dropped, so Heather can tell the patient the day is full and offer the
  // next one instead of promising a call that will not happen.
  const capacity = await getDailyCallCapacity(patientId, scheduledAt);
  if (capacity.atLimit) {
    logger.warn('Refused patient-requested callback: daily call limit reached', {
      patientId,
      scheduledAt: scheduledAt.toISOString(),
      used: capacity.used,
      limit: capacity.limit,
    });
    return {
      booked: false,
      source: 'protocol',
      reason: `daily_call_limit_reached:${capacity.limit}`,
    };
  }

  // Ensure the patient has an active protocol (create a lightweight ad-hoc one
  // if they have none) so the requested callback always has somewhere to live
  // and gets dialed by the scheduler at its time.
  const protocol = await patientProtocolRepository.ensureAdHocProtocol(patientId);
  const touchpoint = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
    channel: 'call',
    scheduledAt,
    purpose: 'patient_requested_callback',
    promptOverride:
      'The patient asked to continue this care conversation by phone at the scheduled time.',
  });

  logger.info('Scheduled patient-requested callback', {
    patientId,
    patientProtocolId: protocol.id,
    touchpointId: touchpoint.id,
    scheduledAt: scheduledAt.toISOString(),
  });

  return {
    booked: true,
    source: 'protocol',
    touchpointId: touchpoint.id,
    scheduledAt: scheduledAt.toISOString(),
  };
}

export function applyQuietHours(date: Date): Date {
  const adjusted = new Date(date);
  const hour = adjusted.getHours();

  if (hour < QUIET_HOURS_START) {
    adjusted.setHours(QUIET_HOURS_START, 0, 0, 0);
    return adjusted;
  }

  if (hour >= QUIET_HOURS_END) {
    adjusted.setDate(adjusted.getDate() + 1);
    adjusted.setHours(QUIET_HOURS_START, 0, 0, 0);
  }

  return adjusted;
}

export async function autoBookPendingOutreachCall(
  patientId: string,
  input: AutoBookInput
): Promise<AutoBookResult> {
  if (!input.patientConfirmed) {
    return { booked: false, reason: 'patient_not_confirmed' };
  }

  const scheduledAt = buildPreferredCallDateTime(input);
  if (!scheduledAt) {
    return { booked: false, reason: 'unparseable_datetime' };
  }

  // An admin stopped all outreach for this patient (0123): nothing is booked or
  // moved, so Heather never promises a call that will not happen. The request
  // itself is still recorded for the care team by the caller.
  if (await isPatientOutreachStopped(patientId)) {
    logger.warn('Refused outreach call booking: outreach stopped for patient', { patientId });
    return { booked: false, reason: 'patient_outreach_stopped' };
  }

  const protocolTouchpoint =
    await patientProtocolRepository.findNextPendingCallTouchpointForPatient(patientId);

  if (protocolTouchpoint) {
    const { scheduledTouchpoint } = protocolTouchpoint;
    const originalScheduledAt = scheduledTouchpoint.scheduledAt.toISOString();

    await patientProtocolRepository.rescheduleTouchpoint(scheduledTouchpoint.id, scheduledAt);
    await patientProtocolRepository.mergeTouchpointResult(scheduledTouchpoint.id, {
      rescheduledVia: 'patient_availability',
      originalScheduledAt,
      patientSuggestedDate: input.suggestedDate || null,
      patientSuggestedTime: input.suggestedTime || null,
    });

    logger.info('Auto-booked protocol outreach call', {
      patientId,
      touchpointId: scheduledTouchpoint.id,
      scheduledAt: scheduledAt.toISOString(),
    });

    const nearTermTimerArmed = maybeArmNearTermCallbackTimer(patientId, scheduledAt);

    return {
      booked: true,
      source: 'protocol',
      touchpointId: scheduledTouchpoint.id,
      scheduledAt: scheduledAt.toISOString(),
      nearTermTimerArmed,
    };
  }

  const campaignIntervention =
    await patientCampaignRepository.findNextPendingCallInterventionForPatient(patientId);

  if (campaignIntervention) {
    const originalScheduledAt = campaignIntervention.scheduledAt.toISOString();
    await patientCampaignRepository.rescheduleIntervention(campaignIntervention.id, scheduledAt);
    await patientCampaignRepository.updateScheduledIntervention(campaignIntervention.id, {
      result: {
        rescheduledVia: 'patient_availability',
        originalScheduledAt,
        patientSuggestedDate: input.suggestedDate || null,
        patientSuggestedTime: input.suggestedTime || null,
      },
    });

    logger.info('Auto-booked campaign outreach call', {
      patientId,
      interventionId: campaignIntervention.id,
      scheduledAt: scheduledAt.toISOString(),
    });

    const nearTermTimerArmed = maybeArmNearTermCallbackTimer(patientId, scheduledAt);

    return {
      booked: true,
      source: 'campaign',
      touchpointId: campaignIntervention.id,
      scheduledAt: scheduledAt.toISOString(),
      nearTermTimerArmed,
    };
  }

  const adHoc = await schedulePatientRequestedCallback(patientId, scheduledAt);
  if (adHoc.booked) {
    return {
      ...adHoc,
      nearTermTimerArmed: maybeArmNearTermCallbackTimer(patientId, scheduledAt),
    };
  }

  return { booked: false, reason: adHoc.reason || 'no_pending_call' };
}
