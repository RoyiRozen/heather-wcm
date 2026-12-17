/**
 * The 9-1-1 safety net for voice calls.
 *
 * Ported from `RealtimeVoiceServer.ensureEmergencyReferralEscalation` as it
 * stands on main (2026-12): teaching-aware on every lane, and the alert level
 * rests on the PATIENT's words (emergency-referral-evidence.ts). An instruction
 * the patient's words do not support raises ONE non-paging review alert; a
 * later supported instruction on the same call still pages.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import {
  detectEmergencyReferral,
  EMERGENCY_REFERRAL_PROMPT_TYPE,
  patientTurnMayReportEmergency,
} from '../../../../packages/triage/src/emergency-referral-detection';
import {
  REFERRAL_EVIDENCE_TURN_WINDOW,
  buildUnsupportedReferralReason,
  patientWordsSupportEmergency,
} from '../../../../packages/triage/src/emergency-referral-evidence';
import { processEscalationToolCall, runWithDevPatientClock } from '../../../../packages/triage/src/escalation-detector';

const logger = createLogger('voice-911-net');

export interface EmergencyReferralNetState {
  id: string;
  patientId?: string;
  transcriptId?: string;
  /** One-shot guard for the emergency page. */
  emergencyReferralEscalated?: boolean;
  /** One-shot guard for the non-paging review alert. */
  emergencyReferralReviewRaised?: boolean;
  /** Set when Heather already raised her own emergency escalation this call. */
  emergencyEscalationCreated?: boolean;
  /** ED lane: teach-back questions and carried conditions read as teaching. */
  voiceProtocol?: string;
  /** In-ED teach-back session: taught/conditional 9-1-1 never pages. */
  edTeachBackSession?: boolean;
  /** Time-travel test call: the alert is stamped on the simulated clock. */
  useDevPatientClock?: boolean;
  llmRouter?: { getHistory?: () => Array<{ role: string; content: string }> };
  /** FEATURE_SYMPTOM_CHECK: an open check ends with this row. */
  symptomCheck?: { noteEscalation: (id: string | null, level: 'emergency' | 'urgent') => void } | null;
}

/** The one writer of the safety net's alert. Tests replace `raise`. */
export const emergencyReferralWriter = {
  raise: raiseEmergencyReferralEscalation,
};

export async function ensureEmergencyReferralEscalation(
  sessionState: EmergencyReferralNetState,
  assistantText: string | undefined,
  options: { includeConditional?: boolean } = {}
): Promise<void> {
  const emergencyReferralIncludesConditional = options.includeConditional === true;
  if (sessionState.emergencyReferralEscalated || !sessionState.patientId) return;

  // Every lane: a 9-1-1 sentence phrased as teaching ("chest pain means call
  // 911", "for any of those, call 9-1-1") is teaching unless the patient's
  // last turn may describe something happening now. ED lane also reads
  // teach-back questions and carried conditions as teaching.
  // VOICE_911_SAFETY_NET_TEACHING_AWARE=false restores the sentence-only
  // detector for every lane.
  const teachingAware =
    (process.env.VOICE_911_SAFETY_NET_TEACHING_AWARE ?? '').trim().toLowerCase() !== 'false';
  const edLane = sessionState.voiceProtocol === 'ed_discharge';
  let detection;
  if (teachingAware) {
    const exchange = latestPatientExchange(sessionState);
    const context = {
      patientReportedEmergency: patientTurnMayReportEmergency(
        exchange.patientTurn,
        exchange.priorAssistantTurn,
        // ED lane (WS-C, switch-gated inside): the one-pass warning-signs questions.
        ...(edLane ? [{ edLane: true }] : [])
      ),
    };
    detection = detectEmergencyReferral(
      assistantText,
      edLane
        ? { lane: 'ed_discharge', inEdSession: sessionState.edTeachBackSession === true, context }
        : { context }
    );
  } else {
    detection = detectEmergencyReferral(assistantText);
  }
  if (!detection.detected) return;

  // In-ED teach-back: the patient is standing in the emergency department and
  // Heather is teaching return precautions. Taught / conditional 9-1-1 never
  // pages here (not even with VOICE_911_ESCALATION_INCLUDE_CONDITIONAL); an
  // IMMEDIATE instruction is not conditional and still pages below.
  if (teachingAware && edLane && detection.conditional && sessionState.edTeachBackSession) {
    logger.info('In-ED teach-back taught 9-1-1 guidance (not escalated)', {
      callflowEvent: 'voice.emergency_referral.in_ed_teaching',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
    });
    return;
  }

  // Contingent advice ("if your breathing gets much worse, call 9-1-1") appears
  // verbatim in approved coaching scripts, so it is logged but not paged unless
  // explicitly opted in.
  if (detection.conditional && !emergencyReferralIncludesConditional) {
    logger.info('Heather gave conditional 9-1-1 guidance (not escalated)', {
      callflowEvent: 'voice.emergency_referral.conditional',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      sentence: detection.sentence,
    });
    return;
  }

  if (sessionState.emergencyEscalationCreated) {
    // Claim the one-shot: the instruction is covered, later turns stay quiet too.
    sessionState.emergencyReferralEscalated = true;
    logger.info('9-1-1 instruction already covered by an emergency escalation', {
      callflowEvent: 'voice.emergency_referral.already_escalated',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      sentence: detection.sentence,
    });
    return;
  }

  // 2026-11-22: the alert level rests on the PATIENT's words, not on Heather's
  // sentence. An emergency needs a recent patient turn carrying an emergency
  // sign; without one the care team gets a non-paging review alert that says
  // so (see emergency-referral-evidence.ts). A later, supported instruction on
  // the same call still pages: the review has its own one-shot.
  // VOICE_911_SAFETY_NET_PATIENT_RECHECK=false restores the sentence-only page.
  const patientRecheck =
    (process.env.VOICE_911_SAFETY_NET_PATIENT_RECHECK ?? '').trim().toLowerCase() !== 'false';
  const evidence = patientRecheck
    ? patientWordsSupportEmergency(recentPatientTurns(sessionState))
    : null;

  if (evidence && !evidence.supported) {
    if (sessionState.emergencyReferralReviewRaised) return;
    sessionState.emergencyReferralReviewRaised = true;
    logger.warn('Heather gave a 9-1-1 instruction the patient\'s words do not support; raising a review alert', {
      callflowEvent: 'voice.emergency_referral.unsupported',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      conditional: detection.conditional,
      sentence: detection.sentence,
    });
    try {
      const reviewId = await emergencyReferralWriter.raise(
        sessionState,
        {
          promptType: EMERGENCY_REFERRAL_PROMPT_TYPE,
          level: 'urgent',
          reason: buildUnsupportedReferralReason(detection.sentence),
          patientMessage: '',
        },
        assistantText ?? ''
      );
      sessionState.symptomCheck?.noteEscalation(reviewId, 'urgent');
    } catch (error) {
      logger.error('Failed to raise 9-1-1 review alert', error, {
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
      });
    }
    return;
  }

  // Claim the one-shot before awaiting so overlapping turns cannot both page.
  sessionState.emergencyReferralEscalated = true;

  logger.warn('Heather directed the patient to emergency services; raising escalation', {
    callflowEvent: 'voice.emergency_referral.escalated',
    sessionId: sessionState.id,
    patientId: sessionState.patientId,
    conditional: detection.conditional,
    sentence: detection.sentence,
    evidenceSource: evidence?.source ?? 'recheck_off',
    evidenceSign: evidence?.sign ?? null,
  });

  try {
    const referralEscalationId = await emergencyReferralWriter.raise(
      sessionState,
      {
        promptType: EMERGENCY_REFERRAL_PROMPT_TYPE,
        level: 'emergency',
        reason: `Heather instructed the patient to call 9-1-1 or go to the emergency room: "${detection.sentence}"`,
        // "Patient said" on the page is the patient's own turn, never Heather's sentence.
        patientMessage: evidence?.turn ? evidence.turn.slice(0, 400) : detection.sentence ?? '',
      },
      assistantText ?? ''
    );
    // FEATURE_SYMPTOM_CHECK (dark): an open check ends RED with this row (one episode, one page).
    sessionState.symptomCheck?.noteEscalation(referralEscalationId, 'emergency');
  } catch (error) {
    // Leave the one-shot claimed: a retry loop on a paging failure would be worse
    // than one missed duplicate. The warn above already records the instruction.
    logger.error('Failed to raise 9-1-1 safety-net escalation', error, {
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
    });
  }
}

/** The one writer of the 9-1-1 safety net's alert (tests replace it; a time-travel call uses the simulated clock). */
async function raiseEmergencyReferralEscalation(
  sessionState: EmergencyReferralNetState,
  args: { promptType: string; level: 'emergency' | 'urgent'; reason: string; patientMessage: string },
  assistantText: string
): Promise<string | null> {
  const referralPatientId = sessionState.patientId as string;
  const raise = () =>
    processEscalationToolCall(referralPatientId, sessionState.transcriptId, args, assistantText, {
      raisedBy: args.level === 'emergency' ? 'speech_net' : 'speech_net_review',
    });
  return sessionState.useDevPatientClock ? runWithDevPatientClock(raise) : raise();
}

/** The patient's latest turns on this call, oldest first (read by the 9-1-1 safety net's recheck). */
function recentPatientTurns(sessionState: EmergencyReferralNetState): string[] {
  let history: Array<{ role: string; content: string }> = [];
  try {
    history = sessionState.llmRouter?.getHistory?.() ?? [];
  } catch {
    history = [];
  }
  return history
    .filter((turn) => turn.role === 'user')
    .map((turn) => String(turn.content ?? ''))
    .filter((text) => text.trim().length > 0)
    .slice(-REFERRAL_EVIDENCE_TURN_WINDOW);
}

/**
 * The patient's latest turn and the Heather turn just before it (what she
 * asked). Read by the 9-1-1 safety net: "Chest pain." answering "What would
 * make you call 911?" is a recitation, not a report.
 */
function latestPatientExchange(sessionState: EmergencyReferralNetState): {
  patientTurn: string | null;
  priorAssistantTurn: string | null;
} {
  let history: Array<{ role: string; content: string }> = [];
  try {
    history = sessionState.llmRouter?.getHistory?.() ?? [];
  } catch {
    history = [];
  }
  let index = history.length - 1;
  while (index >= 0 && history[index].role !== 'user') index -= 1;
  if (index < 0) return { patientTurn: null, priorAssistantTurn: null };
  const patientTurn = String(history[index].content ?? '');
  for (let prior = index - 1; prior >= 0; prior -= 1) {
    const turn = history[prior];
    if (turn.role === 'user') break;
    if (turn.role === 'assistant' && String(turn.content ?? '').trim()) {
      return { patientTurn, priorAssistantTurn: String(turn.content) };
    }
  }
  return { patientTurn, priorAssistantTurn: null };
}
