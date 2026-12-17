/**
 * set_next_call_time — move ONLY the patient's next scheduled call to a time
 * they named (2026-08-24).
 *
 * At wrap-up Heather tells the patient when their next call is and asks what
 * time that day suits them. When they answer, this reschedules that single
 * pending call touchpoint to the stated local time (clamped into the calling
 * window) via the existing rescheduleTouchpointIfPending primitive. It is
 * deliberately scoped to the ONE next call — it does not touch the patient's
 * standing contact preferences or any later day (that is record_contact_
 * preferences' job). One writer, one touchpoint.
 */
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import {
  clampToCallWindow,
  localParts,
  localDateTimeToDate,
  DEFAULT_CALL_WINDOW,
} from '../../storage/src/lib/local-time';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('next-call-time-tool');

export const SET_NEXT_CALL_TIME_TOOL_NAME = 'set_next_call_time';

export function getNextCallTimeTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: SET_NEXT_CALL_TIME_TOOL_NAME,
      description:
        "Move the patient's NEXT scheduled call to a specific time they named for that day. Only call this after the patient gives a clock time; read the result and confirm the new time back to them.",
      parameters: {
        type: 'object',
        properties: {
          preferredTime: {
            type: 'string',
            description:
              'The local time the patient said works for their next call, 24-hour "HH:MM" (e.g. "14:30" for 2:30 pm). Required.',
          },
        },
        required: ['preferredTime'],
      },
    },
  };
}

export type NextCallTimeToolResult = {
  status: 'rescheduled' | 'unchanged' | 'no_call' | 'error' | 'needs_am_pm';
  message: string;
  newTimeLocal?: string;
};

/**
 * Dec 1, 2026 (tester feedback, Jessica's in-ED call): "ten" was set as 10 AM
 * without asking, and on Hal Jordan's calls "11 PM" quietly became 9 AM the
 * next day. With `confirm` on (the guarded test orgs, set by the router), a
 * time the patient gave without morning or evening is asked about first, and a
 * time outside the calling window is explained, with the day, instead of
 * moved in silence. Off = today's behavior and wording.
 */
export type NextCallTimeOptions = {
  confirm?: boolean;
  /** "Morning or evening?" was already asked on this call: never ask twice. */
  amPmAlreadyAsked?: boolean;
  /** The patient's turns on this call, newest last. */
  recentPatientTurns?: readonly string[];
};

const SAID_TIME_OF_DAY = /\b(a\.?\s?m\.?|p\.?\s?m\.?|morning|afternoon|evening|night|tonight|noon|midday|midnight|lunch(?:time)?|dinner(?:time)?|breakfast)\b/i;
const SAID_A_TIME = /\b\d{1,2}(?::\d{2})?\b|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i;

/** The patient named a clock time without morning or evening (in their last three turns). */
export function timeNeedsAmPm(recentPatientTurns: readonly string[] | undefined): boolean {
  const turns = (recentPatientTurns ?? []).slice(-3);
  if (turns.length === 0) return false;
  if (turns.some((turn) => SAID_TIME_OF_DAY.test(turn))) return false;
  return turns.some((turn) => SAID_A_TIME.test(turn));
}

function formatHour(hour24: number): string {
  const suffix = hour24 < 12 ? 'AM' : 'PM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12} ${suffix}`;
}

/** The one next-call touchpoint this tool can move. */
export type NextCallForReschedule = {
  id: string;
  scheduledAt: Date | string;
  timeZone: string;
};

/** Injectable seams (defaults hit the real repository), so the rule is unit-testable. */
export type NextCallTimeToolDeps = {
  now?: () => Date;
  findNextCall?: (patientId: string) => Promise<NextCallForReschedule | null>;
  reschedule?: (touchpointId: string, to: Date) => Promise<boolean>;
};

async function defaultFindNextCall(patientId: string): Promise<NextCallForReschedule | null> {
  // excludeDispatched: skip the call currently in progress so we move the NEXT
  // one (e.g. on the day-0 onboarding call, this targets the day-2 call).
  const next = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(patientId, {
    excludeDispatched: true,
  });
  if (!next?.scheduledTouchpoint?.scheduledAt) return null;
  const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(next.patientProtocol.id);
  return { id: next.scheduledTouchpoint.id, scheduledAt: next.scheduledTouchpoint.scheduledAt, timeZone };
}

export async function processNextCallTimeToolCall(
  patientId: string,
  functionArgs: string | object,
  deps: NextCallTimeToolDeps = {},
  options: NextCallTimeOptions = {}
): Promise<NextCallTimeToolResult> {
  const args: any = typeof functionArgs === 'string' ? JSON.parse(functionArgs || '{}') : functionArgs ?? {};
  const now = deps.now?.() ?? new Date();
  const findNextCall = deps.findNextCall ?? defaultFindNextCall;
  const reschedule =
    deps.reschedule ??
    ((id: string, to: Date) => patientProtocolRepository.rescheduleTouchpointIfPending(id, to));

  const raw = typeof args.preferredTime === 'string' ? args.preferredTime.trim() : '';
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m) {
    return { status: 'error', message: 'Need a specific clock time as HH:MM (24-hour) — ask the patient for a time.' };
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) {
    return { status: 'error', message: 'That time is out of range — ask the patient to restate it.' };
  }
  if (!patientId) throw new Error('Missing patientId for set_next_call_time');

  if (options.confirm && !options.amPmAlreadyAsked && timeNeedsAmPm(options.recentPatientTurns)) {
    const hour12 = hour % 12 === 0 ? 12 : hour % 12;
    return {
      status: 'needs_am_pm',
      message: `Not set yet. They did not say morning or evening. Ask once: "Just to check, is that ${hour12} in the morning or ${hour12} in the evening?" When they answer, call set_next_call_time again with the time they meant.`,
    };
  }

  const next = await findNextCall(patientId);
  if (!next) {
    return { status: 'no_call', message: 'There is no upcoming call on file to move.' };
  }

  const { timeZone } = next;
  const current = new Date(next.scheduledAt);
  const local = localParts(current, timeZone);
  if (local.hour === hour && local.minute === minute) {
    return { status: 'unchanged', message: 'That is already when the next call is set — no change needed.' };
  }

  const desired = localDateTimeToDate({ ...local, hour, minute, second: 0 }, timeZone);
  const window = { ...DEFAULT_CALL_WINDOW, timeZone };
  const clampResult = clampToCallWindow(desired, window);
  const clamped = clampResult.target;
  if (clamped.getTime() <= now.getTime()) {
    return { status: 'error', message: 'That time has already passed for that day — ask for a later time.' };
  }

  const moved = await reschedule(next.id, clamped);
  if (!moved) {
    return { status: 'error', message: 'Could not move that call — it may have already started.' };
  }

  const newTimeLocal = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(clamped);

  logger.info('Next call rescheduled by patient preference', {
    callflowEvent: 'voice.next_call_time.set',
    patientId,
    touchpointId: next.id,
    newTimeLocal,
  });

  if (options.confirm) {
    const day = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(clamped);
    const hours = `${formatHour(window.startHourLocal)} and ${formatHour(window.endHourLocal)}`;
    return {
      status: 'rescheduled',
      newTimeLocal,
      message: clampResult.clamped
        ? `Calls can only be set between ${hours}, so the next call is now ${day} at ${newTimeLocal}. Tell them that, in plain words, and ask if that works. If not, ask for a time between ${hours}.`
        : `Next call set for ${day} at ${newTimeLocal}. Say it back once, for example: "Great, I'll call you ${day} at ${newTimeLocal}."`,
    };
  }

  return {
    status: 'rescheduled',
    newTimeLocal,
    message: `Next call moved to about ${newTimeLocal}. Confirm this time back to the patient.`,
  };
}
