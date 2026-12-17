/**
 * The Day 7 study wrap-up task for the RA (ED pilot program 2026-10-16, PLAN
 * 6.6.10, D14), behind ED_SAFETY_OPS.
 *
 * When Heather's Day 7 call (purpose `ed_day7_wrap_call`) completes, or the
 * patient misses it twice, ONE pending item of type `study_wrap_up` (migration
 * 0120) is created for the research team: "Day 7 wrap-up: call {first name} for
 * the final survey, then email the gift card link." No amount in the copy (the
 * gift card amount and process are owed outside the product). The RA marks it
 * done from the "Study wrap-up" list (PATCH /api/pending-items/:id/complete).
 *
 * Heather giving the survey herself (ED_DAY7_HEATHER_SURVEY) stays a stub, off
 * (OWED O12): nothing here reads it except to say so in the task's log line.
 *
 * Hooked from the Twilio status webhook after the call outcome is recorded.
 * Fire-and-forget; never throws; logs ids only.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { pendingItemRepository } from '../../../../../packages/storage/src/repositories/pending-item-repository';
import { patientProtocolRepository } from '../../../../../packages/storage/src/repositories/patient-protocol-repository';
import { isEdDay7HeatherSurveyEnabled, isEdSafetyOpsEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';

const logger = createLogger('ed-study-wrap-up');

export const ED_DAY7_CALL_PURPOSE = 'ed_day7_wrap_call';
export const STUDY_WRAP_UP_ITEM_TYPE = 'study_wrap_up' as const;

/** Twilio-outcome words the retry ladder treats as "not reached" (call-retry.ts). */
const NOT_REACHED = new Set(['no_answer', 'busy', 'failed', 'voicemail', 'no-answer', 'canceled']);

export function buildStudyWrapUpDescription(firstName: string | null | undefined): string {
  const name = (firstName ?? '').trim() || 'the patient';
  return `Day 7 wrap-up: call ${name} for the final survey, then email the gift card link.`;
}

function purposeOf(snapshot: unknown, fallback?: string | null): string {
  const p = snapshot && typeof snapshot === 'object' ? (snapshot as { purpose?: unknown }).purpose : null;
  return (typeof p === 'string' ? p : (fallback ?? '')).replace(/^manual_/, '');
}

/**
 * R2 P2-20 (pure): could this call's interaction checklist be a Day 7 call?
 * Every Day 7 preset's checklist names a "day7" item; an HF or any other
 * checklist with items and none of them Day 7 is not, so the touchpoint is
 * never read for it. An empty or unknown checklist falls through to the read
 * (today), so a Day 7 call is never missed.
 */
export function mayBeDay7Checklist(expectedItems: unknown): boolean {
  if (!Array.isArray(expectedItems) || expectedItems.length === 0) return true;
  return expectedItems.some((item) => {
    const key = item && typeof item === 'object' ? (item as { key?: unknown }).key : null;
    return typeof key === 'string' && /day7/i.test(key);
  });
}

export type StudyWrapUpOutcome =
  | 'created'
  | 'exists'
  | 'switch_off'
  | 'not_day7'
  | 'not_yet'
  | 'error';

/**
 * Decide from this call's outcome. Completed (reached) -> create. Not reached
 * -> create once this is the second missed Day 7 attempt (retries clone the
 * same snapshot, so they share the purpose).
 */
export async function maybeCreateStudyWrapUp(input: {
  scheduledTouchpointId: string;
  outcome: string;
  now?: Date;
  /** The call's interaction checklist items (R2 P2-20): a pure gate before any read. */
  expectedItems?: unknown;
}): Promise<StudyWrapUpOutcome> {
  if (!isEdSafetyOpsEnabled()) return 'switch_off';
  if (input.expectedItems !== undefined && !mayBeDay7Checklist(input.expectedItems)) return 'not_day7';
  try {
    const details = await patientProtocolRepository.findScheduledTouchpointWithDetails(input.scheduledTouchpointId);
    if (!details) return 'not_day7';
    const purpose = purposeOf(details.scheduledTouchpoint.definitionSnapshot, details.touchpoint?.purpose);
    if (purpose !== ED_DAY7_CALL_PURPOSE) return 'not_day7';

    const reached = input.outcome === 'completed';
    if (!reached) {
      if (!NOT_REACHED.has(input.outcome)) return 'not_yet';
      const since = new Date(new Date(details.patientProtocol.startDate ?? 0).getTime() || 0);
      const rows = await patientProtocolRepository.findTouchpointsScheduledSinceForPatient(details.patient.id, since);
      const missedBefore = rows.filter(
        (r) =>
          r.id !== input.scheduledTouchpointId &&
          purposeOf(r.definitionSnapshot) === ED_DAY7_CALL_PURPOSE &&
          r.status === 'completed'
      ).length;
      // This miss plus at least one earlier completed (not reached) Day 7 attempt.
      if (missedBefore + 1 < 2) return 'not_yet';
    }

    const existing = await pendingItemRepository.findByPatientId(details.patient.id);
    if (existing.some((i) => i.itemType === STUDY_WRAP_UP_ITEM_TYPE)) return 'exists';

    const now = input.now ?? new Date();
    const created = await pendingItemRepository.create({
      patientId: details.patient.id,
      itemType: STUDY_WRAP_UP_ITEM_TYPE,
      description: buildStudyWrapUpDescription(details.patient.firstName),
      dueDate: now.toISOString().slice(0, 10),
      status: 'pending',
      resolutionOwner: 'care_team',
      requiresPatientAction: false,
      source: 'call',
    });
    logger.info('Study wrap-up task created for the RA', {
      callflowEvent: 'ed_study_wrap_up.created',
      patientId: details.patient.id,
      pendingItemId: created.id,
      basis: reached ? 'day7_completed' : 'day7_missed_twice',
      heatherSurvey: isEdDay7HeatherSurveyEnabled(),
    });
    return 'created';
  } catch (error) {
    logger.warn('Study wrap-up task not created (non-blocking)', {
      scheduledTouchpointId: input.scheduledTouchpointId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'error';
  }
}
