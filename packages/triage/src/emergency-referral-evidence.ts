/**
 * Does anything the PATIENT said support the 9-1-1 instruction Heather just gave?
 *
 * The 9-1-1 safety net reads Heather's own sentence. Since April that sentence
 * alone raised an emergency alert, so teaching ("pain in your side can mean a
 * kidney infection, call 9-1-1 now") paged the care team with nothing wrong
 * (9 of the 23 emergency alerts between Oct 1 and Nov 22, 2026). Grammar rules
 * on her sentence were patched eight times and still missed cases.
 *
 * The decision now rests on the patient's words: an emergency alert needs a
 * recent patient turn that carries an emergency sign. Two existing nets are
 * reused as they are (no pattern is copied):
 *   - the regex safety net (negation and recitation guarded), and
 *   - the where-to-go universal 9-1-1 list (hypothetical clauses skipped).
 *
 * Without such a turn the caller raises a non-paging review alert that says so.
 * A net that throws counts as support: a broken check must never hide a page.
 */
import { detectAutoSafetyEscalationFromTranscript } from './escalation-detector';
import { universal911Sign } from './symptom-check/universal-911';

/** How many of the patient's latest turns are read. A real instruction answers what was just said. */
export const REFERRAL_EVIDENCE_TURN_WINDOW = 4;

export interface PatientEmergencyEvidence {
  supported: boolean;
  /** The patient turn that carries the sign (newest first), for the alert's "Patient said". */
  turn: string | null;
  source: 'regex_net' | 'universal_911' | 'check_failed' | null;
  /** The matched sign: the net's promptType or the universal list id. Never patient text. */
  sign: string | null;
}

const NO_SUPPORT: PatientEmergencyEvidence = { supported: false, turn: null, source: null, sign: null };

export function patientWordsSupportEmergency(
  patientTurns: ReadonlyArray<string | null | undefined>,
  window: number = REFERRAL_EVIDENCE_TURN_WINDOW
): PatientEmergencyEvidence {
  const recent = patientTurns
    .filter((turn): turn is string => typeof turn === 'string' && turn.trim().length > 0)
    .slice(-Math.max(1, window))
    .reverse();
  for (const turn of recent) {
    try {
      const hit = detectAutoSafetyEscalationFromTranscript(turn);
      if (hit && hit.level === 'emergency') {
        return { supported: true, turn, source: 'regex_net', sign: hit.promptType };
      }
      const sign = universal911Sign(turn);
      if (sign) {
        return { supported: true, turn, source: 'universal_911', sign: sign.id };
      }
    } catch {
      return { supported: true, turn, source: 'check_failed', sign: null };
    }
  }
  return NO_SUPPORT;
}

export { buildUnsupportedReferralReason } from './emergency-referral-detection';
