/**
 * Timing priors per need type (Blocks 27–28). The receipts live in
 * content/cadence-evidence.md — every clinical line there is [BROCK REVIEW].
 * The reasoning layer consumes THIS file (and the brief as reference text);
 * there is no runtime literature search — the brief changes by reviewed commit.
 */
export type NeedType = 'clinical' | 'comprehension' | 'adherence' | 'social' | 'logistical' | 'behavioral';

export type TimingPrior = {
  /** Hours after the triggering contact within which follow-up helps most. */
  optimalWithinHours: number;
  /** After this many hours the value of a PRN contact has largely decayed. */
  decayHours: number;
  /** One line, plain, why — with its receipt tag from content/cadence-evidence.md. */
  why: string;
  evidenceTag: string;
};

export const TIMING_PRIORS: Record<NeedType, TimingPrior> = {
  clinical: { optimalWithinHours: 0, decayHours: 24, why: 'a clinical finding goes through the escalation pathway now, not the cadence', evidenceTag: 'E-CLIN-01' },
  adherence: { optimalWithinHours: 24, decayHours: 48, why: 'antibiotic / medication initiation is checked within 24h of the Rx — a missed start compounds daily', evidenceTag: 'E-ADH-01' },
  comprehension: { optimalWithinHours: 36, decayHours: 72, why: 'the team\'s own patient interviews: instructions land best 24–48h post-discharge, once home', evidenceTag: 'E-COMP-01' },
  behavioral: { optimalWithinHours: 24, decayHours: 48, why: 'anxiety / worry decays fastest — a next-day touch is worth more than a day-5 one', evidenceTag: 'E-BEH-01' },
  logistical: { optimalWithinHours: 48, decayHours: 96, why: 'transport / booking barriers must be solved BEFORE the dependent event (the appointment)', evidenceTag: 'E-LOG-01' },
  social: { optimalWithinHours: 48, decayHours: 120, why: 'social needs are handed to the care team; a check that the hand-off landed is the follow-up', evidenceTag: 'E-SOC-01' },
};

/** The IRB envelope, as data (Block 28 enforces it in code). */
export const ED_ENVELOPE = {
  windowDays: 7,
  /** Fixed anchors — never skippable. Day 5–6 antibiotic-completion is conditional on antibiotics. */
  anchors: [
    { day: 0, key: 'in_ed_teach_back', label: 'Day 0 in-ED teach-back', conditional: null },
    { day: 1, key: 'day1_check_in', label: 'Day 1 check-in', conditional: null },
    { day: 5, key: 'antibiotic_completion', label: 'Day 5–6 antibiotic completion', conditional: 'antibiotics' as const, latestDay: 6 },
    { day: 7, key: 'close_out', label: 'Day 7 close-out', conditional: null },
  ],
  /** PRN slots exist ONLY between anchors and ONLY when a flagged gap exists. */
  prnAllowedBetweenAnchors: true,
  quietHours: { startHourLocal: 20, endHourLocal: 9 },
} as const;

export const ED_TRANSITIONS_ENVELOPE = {
  windowDays: 7,
  anchors: [
    { day: 0, key: 'ed_intro', label: 'Day 0 ED intro', conditional: null },
    { day: 0, key: 'same_day_call', label: 'Day 0 same-day call', conditional: null },
    { day: 1, key: 'day1_checkin', label: 'Day 1 check-in', conditional: null },
    { day: 2, key: 'day2_call', label: 'Day 2 call', conditional: null },
    {
      day: 5,
      key: 'antibiotic_completion',
      label: 'Day 5–6 antibiotic completion',
      conditional: 'antibiotics' as const,
      latestDay: 6,
    },
    { day: 7, key: 'close_out', label: 'Day 7 close-out', conditional: null },
  ],
  prnAllowedBetweenAnchors: true,
  quietHours: { startHourLocal: 20, endHourLocal: 9 },
} as const;

/**
 * ED comprehension + adaptive follow-up envelope (FEATURE_ED_COMPREHENSION).
 *
 * A NEW, VERSIONED envelope. `ED_ENVELOPE` and `ED_TRANSITIONS_ENVELOPE` are
 * left byte-identical: existing participants keep the policy they enrolled on,
 * and the preset-snapshot test keeps passing untouched.
 *
 * Two things differ from `ED_TRANSITIONS_ENVELOPE`, both from the 2026-09-21
 * discussion:
 *
 *  1. `requiredChannel` is now EXPLICIT on each anchor. In the transitions
 *     lane the Day-1 anchor is satisfied by preset 7's `ed_day1_checkin_sms`,
 *     so "a next-day contact" was a text. The meeting asked for a guaranteed
 *     next-day CALL OPPORTUNITY, so the Day-1 anchor here declares
 *     `requiredChannel: 'call'` and a text cannot satisfy it.
 *
 *  2. `closureAllowedFromDay` marks where proactive contact MAY stop early if
 *     -- and only if -- every obligation is met. Reaching it is necessary,
 *     never sufficient; the caller checks comprehension, safety, medication and
 *     follow-up obligations separately.
 *
 * The 7-day window itself is unchanged: "the next seven days" in the transcript
 * is the existing horizon, not a reset of the episode clock.
 */
export const ED_COMPREHENSION_ENVELOPE = {
  version: 'ed-comprehension-v1',
  windowDays: 7,
  anchors: [
    { day: 0, key: 'ed_intro', label: 'Day 0 ED intro', conditional: null, requiredChannel: 'call' as const },
    { day: 0, key: 'same_day_call', label: 'Day 0 same-day call', conditional: null, requiredChannel: 'call' as const },
    {
      day: 1,
      key: 'day1_call',
      label: 'Day 1 guaranteed call opportunity',
      conditional: null,
      // The delta. An SMS does NOT satisfy this anchor.
      requiredChannel: 'call' as const,
    },
    {
      day: 5,
      key: 'antibiotic_completion',
      label: 'Day 5–6 medication course completion',
      conditional: 'antibiotics' as const,
      latestDay: 6,
      requiredChannel: 'call' as const,
    },
    { day: 7, key: 'close_out', label: 'Day 7 close-out', conditional: null, requiredChannel: 'call' as const },
  ],
  prnAllowedBetweenAnchors: true,
  quietHours: { startHourLocal: 20, endHourLocal: 9 },
  /**
   * Proactive contact may stop from this protocol day onward, once every
   * obligation is met. Before it, improvement reduces contact but never ends it.
   */
  closureAllowedFromDay: 3,
} as const;

/**
 * What it takes to have MET a required-call anchor. These are deliberately
 * distinct: a dialed call nobody answered is not a contact, and an answered
 * call where nothing was assessed is not a completed assessment.
 */
export const REQUIRED_CALL_SATISFACTION = [
  'planned',
  'attempted',
  'answered',
  'assessment_completed',
  'declined',
  'unreachable',
] as const;
export type RequiredCallSatisfaction = (typeof REQUIRED_CALL_SATISFACTION)[number];

/** Only these two mean the guaranteed call opportunity actually happened. */
export const REQUIRED_CALL_MET: ReadonlySet<RequiredCallSatisfaction> = new Set([
  'answered',
  'assessment_completed',
]);

/**
 * A refusal is an OUTCOME, not a failure to deliver: the patient was offered
 * the call and said no. It closes the obligation without pretending contact
 * occurred, and it must never be retried as though it were a missed call.
 */
export const REQUIRED_CALL_CLOSED_WITHOUT_CONTACT: ReadonlySet<RequiredCallSatisfaction> = new Set([
  'declined',
]);
