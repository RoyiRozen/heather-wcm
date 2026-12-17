/**
 * One decision-maker for a symptom (Nov 25, 2026; docs/triage-decision/PLAN.md:
 * "every existing detector becomes a signal that opens this decision").
 *
 * On a call where the triage decision is live (ED at home) or the in-ED rule is
 * on, Heather's own create_escalation for a symptom is checked before any row:
 *
 * - At home: the symptom tool decides. An alert with no RED or YELLOW decision
 *   from assess_ed_symptom in the last 10 minutes is sent back once to run it.
 * - In the ED: the first such alert on the call asks "same as when you came in,
 *   or new or worse?" first (Nadine's first in-ED test call paged an emergency
 *   for chest tightness "about the same" as when she arrived).
 *
 * Never blocks a sign on the universal 9-1-1 list (in the tool's floorSign or
 * in the patient's last four turns), never an alert type that is not a symptom
 * (medicines, gaps, the 911 safety net), and never the same call more than
 * twice at home or once in the ED: a second try goes through. The guard answer
 * rides the existing needs_symptom_check status (no row; the router, realtime
 * and the call-task checklist already treat it as "not recorded").
 *
 * Pure: the router keeps the per-call state and passes it in.
 */
import { brockFloorNet, universalFloorNet } from '../../../../../packages/triage/src/triage-decision/floor';
import type { FloorNet } from '../../../../../packages/triage/src/triage-decision/decide';

/** Alert types that describe a symptom; everything else is never held. */
export const TRIAGE_GUARDED_PROMPT_TYPES: ReadonlySet<string> = new Set([
  'ed-red-flag',
  'chest-pain-syncope',
  'dyspnea-worsening',
  'edema-new-worsening',
  'hypoperfusion-signs',
  'infection-signs',
  'severe-fatigue',
  'pulmonary-embolism',
]);

/** How recent a RED or YELLOW decision must be for the alert it asked for to pass. */
export const TRIAGE_DECISION_FRESH_MS = 10 * 60 * 1000;

export interface TriageGuardRequest {
  promptType: string;
  level: string;
  floorSign: string | null;
}

export interface TriageGuardState {
  setting: 'at_home' | 'in_ed';
  /** When assess_ed_symptom last decided RED or YELLOW on this call (ms), or null. */
  lastAlertDecisionAt: number | null;
  /** How many times this guard already sent an alert back on this call. */
  fires: number;
}

export interface TriageGuardAnswer {
  speakToPatient: string;
  reasonForHeather: string;
}

const MAX_FIRES: Record<TriageGuardState['setting'], number> = { at_home: 2, in_ed: 1 };

export const AT_HOME_GUARD: TriageGuardAnswer = {
  speakToPatient: 'Say nothing about 9-1-1, an alert or where to go yet.',
  reasonForHeather:
    "Not recorded. On this call the symptom tool decides whether a symptom needs an alert. Call assess_ed_symptom now with the patient's own words in patientWords, ask the one question it returns if it returns one, and call create_escalation only if its answer tells you to.",
};

export const IN_ED_GUARD: TriageGuardAnswer = {
  speakToPatient: 'Ask once, in these words: "Is it the same as when you came in, or is it new or worse?"',
  reasonForHeather:
    'Not recorded yet. They are still in the emergency department. If it is new, or worse than when they came in, tell them to tell their nurse or doctor now and call create_escalation again. If it is the same, do not call create_escalation; say once that they can let their nurse or doctor know if it is bothering them.',
};

export function decideTriageEscalationGuard(
  request: TriageGuardRequest,
  state: TriageGuardState,
  recentPatientTurns: readonly string[],
  now: number = Date.now(),
  // At home the decision follows Brock's bank (plain breathlessness asks first); in the ED, today's list.
  floorNet: FloorNet = state.setting === 'at_home' ? brockFloorNet : universalFloorNet
): TriageGuardAnswer | null {
  if (!TRIAGE_GUARDED_PROMPT_TYPES.has(request.promptType)) return null;
  if (request.floorSign) return null;
  if (recentPatientTurns.slice(-4).some((turn) => floorNet(turn) !== null)) return null;
  if (state.fires >= MAX_FIRES[state.setting]) return null;
  if (state.setting === 'at_home') {
    const fresh = state.lastAlertDecisionAt !== null && now - state.lastAlertDecisionAt <= TRIAGE_DECISION_FRESH_MS;
    return fresh ? null : AT_HOME_GUARD;
  }
  return IN_ED_GUARD;
}

/**
 * Nov 26, 2026 (Hal Jordan run 2, Day 2): "my breathing has been kinda short",
 * then "a bit worse". The triage decision decided 911 (a named sign, worse and
 * happening now) and Heather said "call 911", but her emergency alert was
 * refused by the live-evidence gate, which reads only the patient's words and
 * no longer counts mild wording as an emergency. The patient heard 911; the
 * team got only a non-paging review. A 911 decision on the same call in the
 * last few minutes already checked the sign and the patient's words, so the
 * alert it asks for skips that gate. Without one, the gate runs as before.
 */
export const TRIAGE_911_VOUCH_MS = 10 * 60 * 1000;

export function decisionVouchesForEmergency(input: { level: string; last911DecisionAt: number | null; now?: number }): boolean {
  if (input.level !== 'emergency' || input.last911DecisionAt === null) return false;
  return (input.now ?? Date.now()) - input.last911DecisionAt <= TRIAGE_911_VOUCH_MS;
}


/**
 * Nov 27, 2026 (Hal Jordan run 4, Day 2): the decision said YELLOW (back to the
 * ED today, same-day alert), but its answer reached Heather one second after the
 * call's tool limit, so she said 911 and raised an emergency page herself. The
 * late YELLOW then counted as "a fresh decision" and the guard let the page
 * through. An emergency alert on a call whose latest decision (in the last 10
 * minutes) was YELLOW is lowered to the decision's own level (urgent), unless
 * the alert names a floor sign, the patient's recent words carry a 911 sign, or
 * a 911 decision came after it.
 */
export interface AlertAfterDecisionInput {
  floorSign: string | null;
  lastDecisionTier: string | null;
  lastDecisionAt: number | null;
  last911DecisionAt: number | null;
  recentPatientTurns: readonly string[];
  now?: number;
}

/**
 * The alert follows a YELLOW decision made on this call in the last 10 minutes,
 * with nothing since that would make it a 911 (a named floor sign, a 911 sign
 * in the patient's recent words, a later 911 decision).
 */
export function alertFollowsYellowDecision(input: AlertAfterDecisionInput, floorNet: FloorNet = brockFloorNet): boolean {
  const now = input.now ?? Date.now();
  if (input.floorSign) return false;
  if (input.lastDecisionTier !== 'YELLOW' || input.lastDecisionAt === null) return false;
  if (now - input.lastDecisionAt > TRIAGE_DECISION_FRESH_MS) return false;
  if (input.last911DecisionAt !== null && input.last911DecisionAt >= input.lastDecisionAt) return false;
  return !input.recentPatientTurns.slice(-4).some((turn) => floorNet(turn) !== null);
}

export function capEmergencyToDecision(
  input: AlertAfterDecisionInput & { level: string },
  floorNet: FloorNet = brockFloorNet
): 'urgent' | null {
  return input.level === 'emergency' && alertFollowsYellowDecision(input, floorNet) ? 'urgent' : null;
}
