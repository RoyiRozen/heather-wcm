/**
 * How many calls a patient may receive in one calendar day.
 *
 * A day already holds a scheduled check-in plus up to three retries when the
 * first attempts miss; adding callbacks on top of that turns a care programme
 * into repeat dialling. Four is the ceiling for everything combined —
 * protocol calls, retries, and callbacks the patient asked for.
 */
import {
  patientProtocolRepository,
  MAX_CALLS_PER_DAY,
} from '../../storage/src/repositories/patient-protocol-repository';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('daily-call-limit');

export { MAX_CALLS_PER_DAY };

export type DailyCallCapacity = {
  /** Calls already on the books for that day. */
  used: number;
  limit: number;
  /** How many more may be scheduled. Zero means the day is full. */
  remaining: number;
  atLimit: boolean;
};

/**
 * Calls already scheduled for a patient on the calendar day of `at`, across
 * every protocol they are on — the cap is per patient per day, not per
 * protocol, or two protocols could each schedule four.
 *
 * Cancelled and skipped touchpoints do not count: they will not ring.
 * Completed ones do — the patient's phone already rang for those.
 */
export async function getDailyCallCapacity(
  patientId: string,
  at: Date
): Promise<DailyCallCapacity> {
  let used = 0;

  try {
    // Same count the repository enforces with — one implementation, so a
    // pre-flight "you have room" can never disagree with the write that follows.
    used = await patientProtocolRepository.countCallsOnDay(patientId, at);
  } catch (error) {
    // A counting failure must not silently permit unlimited calls, but it must
    // not block a clinically needed one either. Report the day as full-minus-one
    // so a single call still goes through and the error is visible.
    logger.error('Failed to count scheduled calls for the day', error, {
      patientId,
      day: at.toDateString(),
    });
    return {
      used: MAX_CALLS_PER_DAY - 1,
      limit: MAX_CALLS_PER_DAY,
      remaining: 1,
      atLimit: false,
    };
  }

  const remaining = Math.max(0, MAX_CALLS_PER_DAY - used);
  return { used, limit: MAX_CALLS_PER_DAY, remaining, atLimit: remaining === 0 };
}
