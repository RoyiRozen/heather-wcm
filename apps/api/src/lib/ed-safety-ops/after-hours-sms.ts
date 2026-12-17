/**
 * An inbound ED text outside the ED active hours (ED pilot program 2026-10-16,
 * PLAN 6.6.1, D8, behind ED_SAFETY_OPS).
 *
 * The fixed reply (L20, no model turn) goes out ONLY for a text that is
 * clearly not clinical (a thank-you, "who is this", an appointment-time or
 * pharmacy-hours question with no clinical word), or one the knowledge bank
 * answers GREEN from a matched entry (R1 final N-01, OWED W3-7). In order:
 *  1. The HF listener already raised an emergency: no second row (N-06); the
 *     reply is the table's own line for the words, else the 911 text.
 *  2. A 911 sign the bank or the table can miss (self-harm, collapse,
 *     unresponsive, stroke, anaphylaxis, all the pills, chest pain in
 *     Spanish): the 911 text and an emergency alert.
 *  3. Acetaminophen above the safe daily limit: L17 and an emergency alert
 *     (the 911 text when the words carry a 911 sign, R2 P0-2).
 *  4. The bank's RED and YELLOW and the paper list: their alert, and the 911
 *     text or the row's place line (R1-06).
 *  5. GREEN or UNCLEAR: the where-to-go table's ER column and 911 signs.
 *  6. Then L20 for a clearly non-clinical text or a GREEN from a matched
 *     entry; every other text takes the normal model path (today's ED text
 *     prompt: the 911 lines and create_escalation).
 * Nobody is paged outside the hours (escalation-notify.ts); alerts wait on the
 * dashboard. A reply within 60 minutes of a safety text takes the normal path.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isEdSafetyOpsEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import {
  buildEdAfterHoursReply,
  edAfterHoursEmergencyReply,
  edAfterHoursWarningReply,
} from '../../../../../packages/triage/src/ed-pilot/hours';
import {
  edAfterHoursReplyNumber,
  isPatientWithinEdActiveHours,
  sentSafetyTextRecently,
} from '../../../../../packages/triage/src/ed-pilot/hours-runtime';
import { resolveForConversation } from '../../../../../packages/triage/src/where-to-go/resolve';
import type { WhereToGoConversation, WhereToGoResult } from '../../../../../packages/triage/src/where-to-go/types';
import { escalateFromSmsAssessment, type ProcessEscalation, type SmsAssessmentLike } from './sms-assessment-escalation';
import { detectAcetaminophenOverdose, mentionsMedicineAmount } from './overdose-text';
import { after911Words, isClearlyNonClinicalText } from './after-hours-text-rules';
import { wordsCarry911Sign } from '../../../../../packages/triage/src/ed-pilot/emergency-wins';
import { ED_POISON_CONTROL_LINE_EN, ED_POISON_CONTROL_LINE_ES } from './standing-rules';

const logger = createLogger('ed-after-hours-sms');

export type EdAfterHoursKind = 'emergency' | 'overdose' | 'warning' | 'hours';

export interface EdAfterHoursDecision {
  kind: EdAfterHoursKind;
  reply: string;
  /** The deterministic escalation this text raised, if any (ids only). */
  escalationId: string | null;
}

export interface EdAfterHoursInput {
  patient: { id: string; organizationId?: string | null; caseContext?: unknown; language?: string | null };
  transcriptId: string | undefined;
  body: string;
  /** Level of the HF listener's candidate for this text (already escalated by the webhook), or null. */
  listenerLevel: string | null;
  /** The ED knowledge-bank assessment of the text (assess_ed_symptom's core, no model); null when unavailable. */
  assess: () => Promise<SmsAssessmentLike | { error: string } | null>;
  process: ProcessEscalation;
  /** ED_WHERE_TO_GO (WS-B): the text conversation, so the alert records patient_destination. */
  whereToGo?: WhereToGoConversation | null;
  now?: Date;
}

type Lang = 'en' | 'es';

const CHEST_RE = /\b(chest|pecho)\b/i;

function escalationOptions(whereToGo: WhereToGoConversation | null | undefined) {
  return whereToGo
    ? ({ returnDetailed: true, lane: 'ed_discharge', whereToGo, usePatientClock: true } as const)
    : ({ usePatientClock: true } as const);
}

function idOf(created: string | { escalationId: string | null } | null | undefined): string | null {
  return typeof created === 'string' ? created : (created?.escalationId ?? null);
}

/** Raise one alert through the chokepoint; never throws (null on failure, logged). */
async function raise(
  input: EdAfterHoursInput,
  args: { promptType: string; level: 'emergency' | 'urgent'; reason: string }
): Promise<string | null> {
  try {
    return idOf(
      await input.process(
        input.patient.id,
        input.transcriptId,
        { ...args, patientMessage: input.body.slice(0, 500) },
        'ED text after hours: a deterministic check found this; no model turn ran.',
        escalationOptions(input.whereToGo)
      )
    );
  } catch (error) {
    logger.error('After-hours ED alert could not be recorded (the reply still goes out)', error, {
      patientId: input.patient.id,
      transcriptId: input.transcriptId ?? null,
      promptType: args.promptType,
      level: args.level,
    });
    return null;
  }
}

/** The where-to-go result for these words, or null (no conversation, or nothing to resolve). */
function place(input: EdAfterHoursInput, todayTier: 'yellow' | 'unclear'): (WhereToGoResult & { spokenLine?: string }) | null {
  if (!input.whereToGo) return null;
  try {
    const resolved = resolveForConversation({ ...input.whereToGo, channel: 'sms' }, input.body, todayTier, input.now ?? new Date());
    return { ...resolved.result, ...(resolved.spokenLine ? { spokenLine: resolved.spokenLine } : {}) };
  } catch {
    return null;
  }
}

function isErColumn(r: WhereToGoResult): boolean {
  return (
    r.source === 'paper' ||
    // A 911 sign anywhere in the table (a row's 911 sign or the universal 911 list).
    (r.source !== 'default' && r.destination === 'call_911') ||
    (r.source === 'table' && (r.matched?.column === 'er_key' || r.matched?.column === 'er_other' || r.matched?.column === 'paper_warning'))
  );
}

/** The text for a warning sign (R1-06): 911 for a 911 row or chest pain, else the row's own line, else the fixed one. */
function warningReply(input: EdAfterHoursInput, lang: Lang, found: (WhereToGoResult & { spokenLine?: string }) | null): {
  reply: string;
  is911: boolean;
} {
  if (found?.destination === 'call_911' || CHEST_RE.test(input.body)) return { reply: edAfterHoursEmergencyReply(lang), is911: true };
  if (found && found.source !== 'default' && found.spokenLine) return { reply: found.spokenLine, is911: false };
  return { reply: edAfterHoursWarningReply(lang), is911: false };
}

/** Null = take the normal path. Never throws. */
export async function decideEdAfterHoursReply(input: EdAfterHoursInput): Promise<EdAfterHoursDecision | null> {
  if (!isEdSafetyOpsEnabled()) return null;
  const lang: Lang = input.patient.language === 'es' ? 'es' : 'en';
  const log = (decision: EdAfterHoursDecision, timeZone: string) => {
    logger.info('ED text outside the ED hours: fixed reply, no model turn', {
      callflowEvent: 'ed_sms.after_hours.reply',
      patientId: input.patient.id,
      kind: decision.kind,
      escalationId: decision.escalationId,
      timeZone,
    });
    return decision;
  };
  const normalPath = (reason: string) => {
    logger.info('After hours, but the text needs the normal path', {
      callflowEvent: 'ed_sms.after_hours.normal_path',
      patientId: input.patient.id,
      reason,
    });
    return null;
  };
  try {
    const now = input.now ?? new Date();
    const { within, context } = await isPatientWithinEdActiveHours(input.patient, now);
    if (within) return null;
    if (await sentSafetyTextRecently(input.patient.id, now)) return normalPath('safety_text_reply');

    // 1. The listener already raised an emergency (its row exists). R1 final
    // N-06: no second row; the reply is the table's own line for the words
    // ("fever of 103" for a UTI: the ER, as in hours), else the 911 text.
    if (input.listenerLevel === 'emergency') {
      const found = place(input, 'yellow');
      const reply =
        found && found.source !== 'default' && found.destination !== 'call_911' && found.spokenLine
          ? found.spokenLine
          : edAfterHoursEmergencyReply(lang);
      return log({ kind: reply === edAfterHoursEmergencyReply(lang) ? 'emergency' : 'warning', reply, escalationId: null }, context.timeZone);
    }

    // 2. A 911 sign the bank or the table can miss (R1 final N-01: self-harm,
    // collapse, unresponsive, stroke, anaphylaxis, all the pills, chest pain in
    // Spanish): the 911 text and an emergency alert, no model needed.
    if (after911Words(input.body)) {
      const escalationId = await raise(input, {
        promptType: 'ed-red-flag',
        level: 'emergency',
        reason: '[ED text after hours: a 911 sign in the words]',
      });
      return log({ kind: 'emergency', reply: edAfterHoursEmergencyReply(lang), escalationId }, context.timeZone);
    }

    // 3. Acetaminophen above the safe daily limit: L17 and an emergency alert,
    // unless the words carry a 911 sign (R2 P0-2): then the 911 text.
    const overdose = detectAcetaminophenOverdose(input.body);
    if (overdose) {
      const nineOneOne = wordsCarry911Sign(input.body, input.whereToGo);
      const escalationId = await raise(input, {
        promptType: 'medication-dosing-error',
        level: 'emergency',
        reason: `[ED text after hours: acetaminophen above the safe daily limit (${overdose.basis})]`,
      });
      if (nineOneOne) return log({ kind: 'emergency', reply: edAfterHoursEmergencyReply(lang), escalationId }, context.timeZone);
      return log(
        { kind: 'overdose', reply: lang === 'es' ? ED_POISON_CONTROL_LINE_ES : ED_POISON_CONTROL_LINE_EN, escalationId },
        context.timeZone
      );
    }

    // 4. The bank and the paper list. Unavailable: only a clearly
    // non-clinical text gets L20; anything else is the model's (as before).
    let assessment: SmsAssessmentLike | { error: string } | null = null;
    try {
      assessment = await input.assess();
    } catch {
      assessment = null;
    }
    const hoursReply = async () =>
      log(
        {
          kind: 'hours',
          reply: buildEdAfterHoursReply(context.hours, await edAfterHoursReplyNumber(input.patient.organizationId), lang),
          escalationId: null,
        },
        context.timeZone
      );
    if (!assessment || 'error' in assessment) {
      return isClearlyNonClinicalText(input.body) ? hoursReply() : normalPath('assessment_unavailable');
    }
    const outcome = await escalateFromSmsAssessment({
      patientId: input.patient.id,
      transcriptId: input.transcriptId,
      assessment,
      patientWords: input.body,
      process: input.process,
      whereToGo: input.whereToGo ?? null,
    });
    if (outcome.level === 'emergency') {
      return log({ kind: 'emergency', reply: edAfterHoursEmergencyReply(lang), escalationId: outcome.escalationId }, context.timeZone);
    }
    if (outcome.level === 'urgent') {
      const { reply, is911 } = warningReply(input, lang, place(input, 'yellow'));
      return log({ kind: is911 ? 'emergency' : 'warning', reply, escalationId: outcome.escalationId }, context.timeZone);
    }

    // 5. GREEN / UNCLEAR: the where-to-go table's ER column, its 911 signs
    // (the universal list included) and the papers.
    const floor = place(input, 'unclear');
    if (floor && isErColumn(floor) && (floor.destination === 'go_to_er' || floor.destination === 'call_911')) {
      const red = floor.destination === 'call_911';
      const escalationId = await raise(input, {
        promptType: 'ed-red-flag',
        level: red ? 'emergency' : 'urgent',
        reason: `[ED warning sign reported by text after hours, where-to-go ${floor.matched ? `${floor.matched.conditionId}:${floor.matched.column}` : floor.source}]`,
      });
      const { reply, is911 } = red ? { reply: edAfterHoursEmergencyReply(lang), is911: true } : warningReply(input, lang, floor);
      return log({ kind: is911 ? 'emergency' : 'warning', reply, escalationId }, context.timeZone);
    }

    // 6. R1 final N-01 (OWED W3-7): L20 ONLY for a clearly non-clinical text,
    // or one the bank answers GREEN from a matched entry. Everything else takes
    // the normal model path (today's ED text prompt: 911 lines,
    // create_escalation); paging stays suppressed after hours.
    const a = assessment as SmsAssessmentLike;
    const greenFromEntry = a.tier === 'GREEN' && (a.reassuranceEntries?.length ?? 0) > 0;
    if (!input.listenerLevel && !mentionsMedicineAmount(input.body) && (isClearlyNonClinicalText(input.body) || greenFromEntry)) {
      return hoursReply();
    }
    return normalPath(input.listenerLevel ? 'listener_alert' : 'not_clearly_non_clinical');
  } catch (error) {
    logger.warn('After-hours check failed; the normal path answers', {
      patientId: input.patient.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
