/**
 * Billing-READY activity logging for the WCM ED pilot (FEATURE_ED_EPISODE_TRACKING).
 *
 * Every Heather action and every human action on an ED encounter writes one
 * heather_actions row through the ledger's single writer (recordHeatherAction),
 * with the activity fields a future billing layer would need: actor type,
 * activity type, start/stop, linked turns, consent. Nothing here computes a
 * code, a claim, or eligibility (docs/billing-readiness.md) — and AI time is
 * not clinical-staff time; that is counsel's call, not this file's.
 *
 * Flag-first, fire-and-forget, never throws: logging can never slow or break a
 * live call, text or dashboard action. Summaries are fixed templates — the
 * writer refuses free text that could name a patient.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { ActivityType, HeatherActionKind, HeatherActionRefType } from '../../../../../packages/storage/src/schema';
import { isEdEpisodeTrackingEnabled, recordHeatherAction } from '../../../../../packages/triage/src/heather-actions';

const logger = createLogger('ed-episode-activity');

export interface EdActivityInput {
  patientId: string | null;
  transcriptId?: string | null;
  actorType: 'AI' | 'HUMAN';
  activityType: ActivityType;
  kind: HeatherActionKind;
  /** A fixed template — never patient words. */
  summary: string;
  startedAt?: Date;
  endedAt?: Date;
  linkedTurnRefs?: string[];
  consentFlags?: Record<string, boolean>;
  refType?: HeatherActionRefType;
  refId?: string;
}

export function logEdActivity(input: EdActivityInput): void {
  if (!isEdEpisodeTrackingEnabled() || !input.patientId) return;
  const now = new Date();
  void recordHeatherAction(
    {
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      kind: input.kind,
      actor: input.actorType === 'AI' ? 'heather' : 'navigator',
      summary: input.summary,
      refType: input.refType,
      refId: input.refId,
      outcome: 'done',
      actorType: input.actorType,
      activityType: input.activityType,
      startedAt: input.startedAt ?? now,
      endedAt: input.endedAt ?? now,
      linkedTurnRefs: input.linkedTurnRefs ?? [],
      consentFlags: input.consentFlags ?? {},
    },
    { isEnabled: isEdEpisodeTrackingEnabled }
  ).catch((error: unknown) =>
    logger.warn('ED activity not logged', { error: error instanceof Error ? error.message : String(error), activityType: input.activityType })
  );
}

/** Fixed summaries so no free text ever reaches the ledger. */
export const ACTIVITY_SUMMARIES = {
  educationAnswered: 'Answered a question from approved ED sources',
  educationDeferred: 'Deferred a question to the care team (not in approved sources)',
  symptomAssessed: 'Checked a symptom against the condition red flags',
  teachBackScored: 'Scored a teach-back topic in the patient’s own words',
  closureDrafted: 'Drafted the episode closure note for review',
  closureApproved: 'Reviewed and approved the episode closure note',
  closureReturned: 'Returned the episode closure note for more follow-up',
  followUpChecked: 'Confirmed follow-up appointment status',
} as const;
