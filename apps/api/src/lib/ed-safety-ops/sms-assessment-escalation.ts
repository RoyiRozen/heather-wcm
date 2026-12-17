/**
 * F13 (ED pilot program 2026-10-16, P0, always on): a warning sign reported by
 * TEXT must reach the dashboard.
 *
 * By text, `assess_ed_symptom` runs inside the model's tool turn, but the reply
 * that follows has no tools (webhooks.ts), so the `create_escalation` its
 * RED/YELLOW instruction asks for could never run in the same exchange, and the
 * HF listener misses most ED signs. Here the tier and the patient's words are
 * already known, so the escalation is created deterministically through the one
 * chokepoint (`processEscalationToolCall`): RED → emergency, YELLOW → urgent,
 * promptType `ed-red-flag`. Additive only: nothing that escalated before stops
 * escalating (invariant 1); a later `create_escalation` for the same sign is a
 * duplicate of this row (same transcript, category and level).
 *
 * WS-E (sibling 2) later rewrites the SMS create_escalation dispatch; keep this
 * small. Never throws: a failure is retried once, then logged (ids only) and
 * the reply goes on with a note that the alert is not recorded (R2 P2-10).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';

const logger = createLogger('ed-sms-assessment-escalation');

export interface SmsAssessmentLike {
  tier?: string;
  matchedConcepts?: Array<{ concept?: string; sourceId?: string }>;
  chestCheck?: { status?: string };
  /** The bank's on-track entries behind a GREEN (after hours, a GREEN from a matched entry gets L20). */
  reassuranceEntries?: Array<{ sourceId?: string; text?: string }>;
}

/**
 * The one chokepoint (processEscalationToolCall). With a where-to-go
 * conversation (ED_WHERE_TO_GO, WS-B) the call is the detailed ED form, so the
 * row records `patient_destination` the same way the texted create_escalation
 * does; without one it is today's plain call.
 */
export type ProcessEscalation = (
  patientId: string,
  transcriptId: string | undefined,
  args: { promptType: string; level: 'emergency' | 'urgent'; reason: string; patientMessage: string },
  aiResponse: string,
  options:
    | { usePatientClock: true }
    | { returnDetailed: true; lane: 'ed_discharge'; whereToGo: WhereToGoConversation; usePatientClock: true }
) => Promise<string | { escalationId: string | null }>;

export interface SmsAssessmentEscalationOutcome {
  created: boolean;
  level: 'emergency' | 'urgent' | null;
  escalationId: string | null;
  /** R2 P2-10: the create failed twice (first try and one retry); the row is not there. */
  failed?: true;
}

/** The level a decided assessment maps to; null for GREEN, UNCLEAR, an error or a chest check still asking. */
export function smsAssessmentEscalationLevel(assessment: SmsAssessmentLike | { error: string } | null | undefined):
  | 'emergency'
  | 'urgent'
  | null {
  if (!assessment || 'error' in assessment) return null;
  if (assessment.chestCheck?.status === 'asking') return null;
  if (assessment.tier === 'RED') return 'emergency';
  if (assessment.tier === 'YELLOW') return 'urgent';
  return null;
}

/** Fixed reason text: the matched concept names from the bank (no patient words; those go in patientMessage). */
export function smsAssessmentReason(assessment: SmsAssessmentLike, level: 'emergency' | 'urgent'): string {
  const concepts = (assessment.matchedConcepts ?? [])
    .map((c) => (c.concept ?? '').trim())
    .filter(Boolean)
    .slice(0, 3);
  const what = concepts.length ? concepts.join('; ') : 'a warning sign';
  return `[ED warning sign reported by text, knowledge bank ${level === 'emergency' ? 'RED' : 'YELLOW'}] ${what}`.slice(0, 400);
}

export async function escalateFromSmsAssessment(input: {
  patientId: string;
  transcriptId: string | undefined;
  assessment: SmsAssessmentLike | { error: string } | null | undefined;
  patientWords: string;
  process: ProcessEscalation;
  /** ED_WHERE_TO_GO (WS-B): the text conversation, when the caller has it (records patient_destination). */
  whereToGo?: WhereToGoConversation | null;
}): Promise<SmsAssessmentEscalationOutcome> {
  const level = smsAssessmentEscalationLevel(input.assessment);
  if (!level) return { created: false, level: null, escalationId: null };
  const attempt = () =>
    input.process(
      input.patientId,
      input.transcriptId,
      {
        promptType: 'ed-red-flag',
        level,
        reason: smsAssessmentReason(input.assessment as SmsAssessmentLike, level),
        patientMessage: input.patientWords.slice(0, 500),
      },
      'ED text: assess_ed_symptom decided this tier; the escalation is created without a second model call (F13).',
      input.whereToGo
        ? { returnDetailed: true, lane: 'ed_discharge', whereToGo: input.whereToGo, usePatientClock: true }
        : { usePatientClock: true }
    );
  try {
    // R2 P2-10: one retry. The chokepoint's dedup (same transcript, category
    // and level) makes a retry after a partial first try a duplicate, not a
    // second row.
    const created = await attempt().catch((firstError) => {
      logger.warn('ED text warning sign: first create failed, retrying once', {
        callflowEvent: 'ed_sms.assessment_escalation_retry',
        patientId: input.patientId,
        transcriptId: input.transcriptId ?? null,
        level,
        error: firstError instanceof Error ? firstError.message : String(firstError),
      });
      return attempt();
    });
    const escalationId = typeof created === 'string' ? created : (created?.escalationId ?? null);
    logger.info('ED text warning sign recorded for the care team', {
      callflowEvent: 'ed_sms.assessment_escalation',
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      escalationId,
      level,
    });
    return { created: true, level, escalationId };
  } catch (error) {
    logger.error('ED text warning sign could not be recorded (the reply still goes out)', error, {
      callflowEvent: 'ed_sms.assessment_escalation_failed',
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      level,
    });
    return { created: false, level, escalationId: null, failed: true };
  }
}

/**
 * The tool result the follow-up reply reads: the same assessment plus one line
 * saying the alert is already recorded, so the model does not promise a call
 * and does not try to escalate again (it has no tools on that turn).
 *
 * R2 P2-10: when the create failed (after the retry) the note says it is NOT
 * recorded and that there are no tools on this turn, so the reply neither
 * claims the care team knows nor tries a create_escalation it cannot run.
 */
export const SMS_ALERT_NOT_RECORDED_NOTE =
  'The alert for the care team could NOT be recorded from this assessment, and there are no tools on this turn, so skip any create_escalation step. Do not say the care team knows, and do not say anyone will call, text, or reach out to them. Tell them what THEY do next, from the instruction above.';

export function withSmsEscalationNote<T extends object>(assessment: T, outcome: SmsAssessmentEscalationOutcome): T {
  if (outcome.failed) return { ...assessment, alertRecorded: false, alertNote: SMS_ALERT_NOT_RECORDED_NOTE };
  if (!outcome.created) return assessment;
  return {
    ...assessment,
    alertRecorded: true,
    alertNote:
      'The alert for the care team is already recorded from this assessment. Do not say anyone will call, text, or reach out to them. Tell them what THEY do next, from the instruction above.',
  };
}
