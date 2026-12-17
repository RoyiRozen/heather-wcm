/**
 * What the care team is told about an alert beyond its reason (2026-11-22):
 * where Heather sent the patient, and which mechanism raised the alert.
 * Fixed wording only; an unknown value shows nothing.
 */

export type AlertPatientDestination =
  | 'call_911'
  | 'go_to_er'
  | 'call_ed_follow_up_office'
  | 'call_regular_doctor';

const DESTINATION_LABELS: Record<AlertPatientDestination, string> = {
  call_911: 'Call 911',
  go_to_er: 'Go back to the emergency department',
  call_ed_follow_up_office: 'Call the ED follow-up office',
  call_regular_doctor: 'Call their regular doctor',
};

/** "Call 911", or null when no destination was recorded. */
export function patientDestinationLabel(destination: string | null | undefined): string | null {
  if (!destination) return null;
  return DESTINATION_LABELS[destination as AlertPatientDestination] ?? null;
}

const SOURCE_LABELS: Record<string, string> = {
  heather_tool: 'Heather, during the conversation',
  triage_tool: 'Triage rules',
  listener_regex: "Keyword check on the patient's words",
  listener_model: 'Listener model',
  speech_net: 'Safety net: Heather said to call 911',
  speech_net_review: 'Safety net review: Heather said 911, no emergency sign from the patient',
  sms_rubric: 'Keyword check on a text',
  ed_sms_assessment: 'Symptom assessment on a text',
  ed_after_hours: 'After-hours text reply',
  weight_tool: 'Weight reading',
  medication_tool: 'Medicine report',
  wound_check: 'Wound check',
  symptom_check: 'Symptom check',
  second_reader: 'Second reader',
  safety_audit: 'Post-call safety review',
  consumer: 'Consumer chat',
  public_chat: 'Public chat',
  voice_lab: 'Voice lab',
};

/** "Heather, during the conversation", or null for an untagged alert. */
export function alertSourceLabel(raisedBy: string | null | undefined): string | null {
  if (!raisedBy) return null;
  return SOURCE_LABELS[raisedBy] ?? null;
}

/** True for the non-paging review Heather's own 911 sentence raises. */
export function isSpeechNetReview(raisedBy: string | null | undefined): boolean {
  return raisedBy === 'speech_net_review';
}

/**
 * Nov 25, 2026: the "why" on the alert card. Plain lines from the triage
 * decision behind the alert: how it compared with when they left, whether it
 * was happening now, who decided, what the rules changed, and the model's own
 * short reason. Fixed wording; an unknown code shows nothing. Empty = no section.
 */
export interface AlertDecisionBasisLike {
  decidedBy: string;
  comparedToDischarge: string;
  happeningNow: string;
  redSignId: string | null;
  adjustments: string[];
  reason: string | null;
  todayTier: string | null;
  destination?: string | null;
}

const COMPARED_LABELS: Record<string, string> = {
  new: 'new',
  worse: 'worse',
  different: 'different',
  same: 'the same',
  better: 'better',
  gone: 'gone',
};

const NOW_LABELS: Record<string, string> = { yes: 'yes', no: 'no' };

const SIGN_LABELS: Record<string, string> = {
  u911_breathing: 'trouble breathing',
  'edkb:low_risk_chest_pain:red-flag:recurrent-or-worsening-chest-discomfort': 'chest pain worse or back since discharge, happening now',
  u911_airway: 'face, lip or throat swelling',
  u911_blue: 'blue or gray lips',
  u911_confusion: 'new confusion',
  u911_fainting: 'fainting',
  u911_bleeding: 'heavy bleeding',
  u911_stroke: 'stroke signs',
  u911_chest_crushing: 'crushing chest pain',
  u911_self_harm: 'thoughts of self-harm',
  u911_overdose: 'an overdose',
  u911_oxygen: 'a low oxygen reading',
};

const DECIDED_BY_LABELS: Record<string, string> = {
  floor: 'a sign on the call 911 list',
  brock_rule: "a fixed rule from Brock's knowledge bank",
  model: 'the triage model, checked against the rules',
  ceiling: "the rules (they changed the model's choice)",
  unsure: 'unsure, so flagged for the care team to review today',
  fallback: 'the usual rules (the triage model did not answer)',
};

const ADJUSTMENT_LABELS: Record<string, string> = {
  no_proposal: 'The triage model gave no usable answer.',
  ungrounded_basis: "The model's reasons were not in the patient's words, so it was not trusted.",
  ceiling_911_without_sign: "911 was lowered to the emergency department: no sign from the 911 list in the patient's words.",
  office_unavailable: 'The ED follow-up office was closed or not set up.',
  care_team_raised: 'The rules raised the care-team alert.',
  care_team_lowered: 'The rules lowered the care-team alert.',
};

const TIER_LABELS: Record<string, string> = { RED: 'emergency', YELLOW: 'urgent', GREEN: 'no alert', UNCLEAR: 'not decided' };

export function decisionBasisLines(basis: AlertDecisionBasisLike | null | undefined): string[] {
  if (!basis) return [];
  const lines: string[] = [];
  const compared = COMPARED_LABELS[basis.comparedToDischarge];
  if (compared) lines.push(`Compared with when they left: ${compared}`);
  const now = NOW_LABELS[basis.happeningNow];
  if (now) lines.push(`Happening now: ${now}`);
  const by = DECIDED_BY_LABELS[basis.decidedBy];
  if (by) {
    const sign = (basis.decidedBy === 'floor' || basis.decidedBy === 'brock_rule') && basis.redSignId ? SIGN_LABELS[basis.redSignId] : undefined;
    lines.push(`Decided by: ${by}${sign ? ` (${sign})` : ''}`);
  }
  for (const code of basis.adjustments ?? []) {
    const label = ADJUSTMENT_LABELS[code];
    if (label) lines.push(label);
  }
  if (basis.reason && basis.reason.trim()) lines.push(`Reasoning: ${basis.reason.trim()}`);
  const older = basis.todayTier ? TIER_LABELS[basis.todayTier] : undefined;
  if (older && lines.length > 0) lines.push(`The older rules would have said: ${older}`);
  return lines;
}
