/**
 * Triage decision, the pure rules (docs/triage-decision/PLAN.md).
 *
 *   1. Floor.    A sign on the signed call-9-1-1 list in the patient's own words
 *                decides at once: 9-1-1 and the on-call page. No questions.
 *   2. Ask.      Anything else needs the baseline first: is this new, worse or
 *                different from when you left, or about the same?
 *   3. Decide.   The reasoning model proposes from the closed lists; the
 *                verifier below is the ceiling. A 9-1-1 proposal needs a named
 *                sign and the patient's verbatim words; quotes that are not in
 *                the patient's words are dropped; no usable proposal means a
 *                clinician reviews the same day and Heather gives no 9-1-1 line.
 *
 * No I/O here: the floor net and the proposal are passed in.
 */
import { isQuoteGroundedInPatientTurns } from '../symptom-grounding';
import {
  CARE_TEAM_ACTIONS,
  PATIENT_DESTINATIONS,
  type CareTeamAction,
  type PatientDestination,
  type TriageAdjustment,
  type TriageContext,
  type TriageDecision,
  type TriageFacts,
  type TriageProposal,
} from './types';

/** Reads the patient's words for a sign on the call-9-1-1 list (see floor.ts for the real one). */
export type FloorNet = (text: string) => { id: string } | null;

export const destinationRank = (d: PatientDestination): number => PATIENT_DESTINATIONS.indexOf(d);
export const careTeamRank = (a: CareTeamAction): number => CARE_TEAM_ACTIONS.indexOf(a);

export function factsText(facts: Pick<TriageFacts, 'patientWords' | 'answers'>): string {
  return [facts.patientWords, facts.answers ?? ''].map((part) => part.trim()).filter(Boolean).join('. ');
}

export function tierFor(destination: PatientDestination, careTeam: CareTeamAction): TriageDecision['tier'] {
  if (destination === 'call_911') return 'RED';
  if (destination === 'go_to_er' || careTeamRank(careTeam) >= careTeamRank('same_day')) return 'YELLOW';
  return 'GREEN';
}

/** Step 1. A call-9-1-1 sign in the patient's words, or null. */
export function decideFloor(facts: TriageFacts, floorNet: FloorNet): TriageDecision | null {
  const text = factsText(facts);
  if (!text) return null;
  const sign = floorNet(text);
  if (!sign) return null;
  return {
    destination: 'call_911',
    careTeam: 'page_now',
    tier: 'RED',
    decidedBy: 'floor',
    redSignId: sign.id,
    basis: [],
    reason: 'A sign on the call 9-1-1 list, in the patient\'s own words.',
    adjustments: [],
  };
}

/**
 * Nov 27, 2026 (Hal Jordan runs 4 and 5, Day 2): the same words ("a little
 * worse", "having it right now") came out YELLOW on one run and RED on the
 * next, because the model picked the tier. Brock's chest pain RED item
 * "Recurrent or worsening chest discomfort" names this case outright ("pain
 * more severe ... than the episode evaluated in the emergency department",
 * "returns after discharge"). Where Brock is that clear, a fixed rule decides:
 * the patient's condition carries the item, their words are about the chest,
 * it is worse than (or new since) when they left, and it is happening now.
 * "About the same", "better", "gone" or "it passed" never meet the rule; the
 * model decides those as before.
 */
export const BROCK_WORSENING_RULES: ReadonlyArray<{ redSignIdSuffix: string; symptom: RegExp; notSymptom?: RegExp }> = [
  {
    redSignIdSuffix: ':red-flag:recurrent-or-worsening-chest-discomfort',
    symptom: /\b(chest|breast ?bone|sternum)\b/i,
    notSymptom: /\b(congest\w*|cough\w*|phlegm|mucus|cold)\b/i,
  },
];

export function decideBrockRule(facts: TriageFacts, context: TriageContext): TriageDecision | null {
  if (context.setting !== 'at_home' || !context.brockRed?.length) return null;
  if (facts.happeningNow !== 'yes') return null;
  if (facts.comparedToDischarge !== 'worse' && facts.comparedToDischarge !== 'new') return null;
  const words = facts.patientWords.trim();
  const text = factsText(facts);
  for (const rule of BROCK_WORSENING_RULES) {
    const sign = context.brockRed.find((candidate) => candidate.id.endsWith(rule.redSignIdSuffix));
    if (!sign) continue;
    if (!rule.symptom.test(text) || (rule.notSymptom && rule.notSymptom.test(text))) continue;
    return {
      destination: 'call_911',
      careTeam: 'page_now',
      tier: 'RED',
      decidedBy: 'brock_rule',
      redSignId: sign.id,
      basis: words ? [words] : [],
      reason: `Brock's RED item "${sign.text.split(':')[0].trim()}": the symptom is ${facts.comparedToDischarge === 'new' ? 'back since discharge' : 'worse than at discharge'} and happening now.`,
      adjustments: [],
    };
  }
  return null;
}

export type RequiredQuestionKey = 'comparedToDischarge' | 'happeningNow';

/** The fixed questions (wording pending Brock). One per turn, baseline first. */
export const REQUIRED_QUESTIONS: Record<RequiredQuestionKey, { at_home: string; in_ed: string }> = {
  comparedToDischarge: {
    at_home: 'Is this new, worse, or different from when you left the emergency department, or is it about the same?',
    in_ed: 'Is this new or worse compared with when the team last checked on you, or is it about the same?',
  },
  happeningNow: {
    at_home: 'Are you having it right now, or has it passed?',
    in_ed: 'Are you having it right now, or has it passed?',
  },
};

/** Step 2. The next fact the decision needs, or null when it has enough. */
export function nextRequiredQuestion(
  facts: TriageFacts,
  setting: TriageContext['setting'] = 'at_home'
): { key: RequiredQuestionKey; text: string } | null {
  if (facts.comparedToDischarge === 'unknown') {
    return { key: 'comparedToDischarge', text: REQUIRED_QUESTIONS.comparedToDischarge[setting] };
  }
  // "Gone" already answers it; otherwise the decision should know whether it is happening now.
  if (facts.happeningNow === 'unknown' && facts.comparedToDischarge !== 'gone') {
    return { key: 'happeningNow', text: REQUIRED_QUESTIONS.happeningNow[setting] };
  }
  return null;
}

/** No usable proposal: a clinician looks today, and Heather gives no 9-1-1 line (Royi, 2026-11-22). */
export function unsureDecision(adjustments: TriageAdjustment[]): TriageDecision {
  return {
    destination: 'noted',
    careTeam: 'same_day',
    tier: 'YELLOW',
    decidedBy: 'unsure',
    redSignId: null,
    basis: [],
    reason: 'Heather could not complete the check. Please review today.',
    adjustments,
  };
}

/** Step 3. The ceiling over the model's proposal. Deterministic; every change is a fixed code. */
export function verifyProposal(
  proposal: TriageProposal | null | undefined,
  facts: TriageFacts,
  context: TriageContext
): TriageDecision {
  if (!proposal) return unsureDecision(['no_proposal']);
  const adjustments: TriageAdjustment[] = [];
  const turns = [facts.patientWords, facts.answers ?? ''].filter((turn) => turn.trim());

  const basis = (proposal.basis ?? [])
    .map((quote) => (typeof quote === 'string' ? quote.trim() : ''))
    .filter((quote) => quote && isQuoteGroundedInPatientTurns(quote, turns).grounded);
  const droppedQuotes = (proposal.basis ?? []).length - basis.length;

  let destination = proposal.destination;
  let careTeam = proposal.careTeam;
  let redSignId: string | null = null;

  // Anything above "noted" must rest on the patient's own words.
  if (destination !== 'noted' && basis.length === 0) {
    return unsureDecision(['ungrounded_basis']);
  }
  if (droppedQuotes > 0) adjustments.push('ungrounded_basis');

  if (destination === 'call_911') {
    const named = context.call911Signs.some((sign) => sign.id === proposal.redSignId);
    if (named) {
      redSignId = proposal.redSignId ?? null;
    } else {
      // The ceiling: no named sign from the signed list, no 9-1-1. Back to the ED, and a clinician today.
      destination = 'go_to_er';
      adjustments.push('ceiling_911_without_sign');
    }
  }

  if (destination === 'call_ed_follow_up_office' && !context.officeAvailable) {
    destination = 'call_regular_doctor';
    if (careTeamRank(careTeam) < careTeamRank('same_day')) careTeam = 'same_day';
    adjustments.push('office_unavailable');
  }

  // The care-team action follows the place: the page is for 9-1-1 only, and a
  // patient sent back to the ED is always seen by a clinician the same day.
  const wanted: CareTeamAction =
    destination === 'call_911'
      ? 'page_now'
      : careTeam === 'page_now'
        ? 'same_day'
        : destination === 'go_to_er' && careTeamRank(careTeam) < careTeamRank('same_day')
          ? 'same_day'
          : careTeam;
  if (wanted !== careTeam) {
    adjustments.push(careTeamRank(wanted) > careTeamRank(careTeam) ? 'care_team_raised' : 'care_team_lowered');
    careTeam = wanted;
  }

  return {
    destination,
    careTeam,
    tier: tierFor(destination, careTeam),
    decidedBy: adjustments.includes('ceiling_911_without_sign') ? 'ceiling' : 'model',
    redSignId,
    basis,
    reason: (proposal.reason ?? '').replace(/\s+/g, ' ').replace(/—/g, ',').trim().slice(0, 200),
    adjustments,
  };
}

export type TriageStep =
  | { status: 'decided'; decision: TriageDecision }
  | { status: 'asking'; key: RequiredQuestionKey; question: string }
  | { status: 'needs_proposal' };

/** The whole order in one place: floor, then the baseline question, then the model under the ceiling. */
export function decideTriage(input: {
  facts: TriageFacts;
  context: TriageContext;
  floorNet: FloorNet;
  /** undefined = not asked yet; null = asked and nothing usable came back. */
  proposal?: TriageProposal | null;
}): TriageStep {
  const floor = decideFloor(input.facts, input.floorNet);
  if (floor) return { status: 'decided', decision: floor };
  const question = nextRequiredQuestion(input.facts, input.context.setting);
  if (question) return { status: 'asking', key: question.key, question: question.text };
  const rule = decideBrockRule(input.facts, input.context);
  if (rule) return { status: 'decided', decision: rule };
  if (input.proposal === undefined) return { status: 'needs_proposal' };
  return { status: 'decided', decision: verifyProposal(input.proposal, input.facts, input.context) };
}
