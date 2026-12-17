/**
 * /try coached re-calls (FEATURE_TESTER_REPLY_RETRY): what the voice session
 * reads when it starts. Switch first (both the tester workflow and reply
 * retries), so a deploy with either off does no lookup and every prompt is
 * byte-identical. Only a tester call row with coached_from_call_id set and
 * corrections stored on it gives a block; every other call gets null. Never
 * throws: a failed lookup is a call without coaching.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { TesterCall } from '../../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../feature-flags';
import { buildCoachingBlock } from './coaching-model';
import { isTesterWorkflowEnabled } from './settings';

const logger = createLogger('tester-coaching');

/** A coached call is looked up by its patient only if it was opened this recently. */
const PATIENT_LOOKUP_WINDOW_MS = 15 * 60 * 1000;

export interface TesterCoachingLookup {
  findCallByStreamingSessionId(id: string): Promise<TesterCall | null>;
  findNewestInProgressCallForPatient(patientId: string, since: Date): Promise<TesterCall | null>;
}

export function isTesterCoachingEnabled(): boolean {
  return isTesterWorkflowEnabled() && isFeatureEnabled('FEATURE_TESTER_REPLY_RETRY');
}

async function realLookup(): Promise<TesterCoachingLookup> {
  const { testerRepository } = await import('../../../../../packages/storage/src/repositories/tester-repository');
  return testerRepository;
}

/**
 * The coaching block for this voice session, or null. Matched by the streaming
 * session id the dial recorded; if the session started before that id was
 * saved, the newest in-flight tester call of this patient (a tester patient
 * belongs to one run, with one call at a time).
 */
export async function testerCoachingBlockForCall(
  input: { sessionId: string; patientId: string | null | undefined },
  lookup?: TesterCoachingLookup,
  now: () => Date = () => new Date()
): Promise<string | null> {
  if (!isTesterCoachingEnabled()) return null;
  try {
    const source = lookup ?? (await realLookup());
    let call = await source.findCallByStreamingSessionId(input.sessionId);
    if (!call && input.patientId) {
      const newest = await source.findNewestInProgressCallForPatient(
        input.patientId,
        new Date(now().getTime() - PATIENT_LOOKUP_WINDOW_MS)
      );
      if (newest && (!newest.streamingSessionId || newest.streamingSessionId === input.sessionId)) call = newest;
    }
    if (!call?.coachedFromCallId) return null;
    const block = buildCoachingBlock(call.coaching);
    if (!block) return null;
    logger.info('Tester coaching added to the call', {
      callflowEvent: 'tester.coaching_applied',
      sessionId: input.sessionId,
      testerCallId: call.id,
      coachedFromCallId: call.coachedFromCallId,
      corrections: Array.isArray(call.coaching) ? call.coaching.length : 0,
    });
    return block;
  } catch (error) {
    logger.warn('Tester coaching lookup failed; the call runs without it', {
      callflowEvent: 'tester.coaching_lookup_failed',
      sessionId: input.sessionId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}
