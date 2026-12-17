/**
 * Wound episode simulation archetypes — DATA ONLY.
 *
 * Every person, organization, destination, identifier, quote and event below is
 * fictional and synthetic. The simulation engine
 * (`wound-episode-simulation.ts`) resolves this fixed data through the REAL
 * pure domain functions the product uses: discharge requirement derivation,
 * coverage resolution, the routing table, the follow-up requirement edge
 * matrix, the Heather-action writer's validator, the exception reasons and
 * their proposed-action templates, the resolution ledger and episode assembly.
 *
 * Structure mirrors `ed-episode-archetypes.ts` on purpose, with two wound
 * additions on the event shape: `visit` (one wound-center visit in the course)
 * and `proposal` (a rung-3 action Heather proposes and a care manager approves
 * in one tap).
 *
 * No wall clock is read anywhere: every instant is a fixed ISO string plus a
 * day/hour/minute offset resolved in the patient's IANA time zone.
 */

import type { DischargeSummaryParsed } from './discharge-parser';
import type { EpisodeActionRow } from './ed-episode';
import type {
  FollowupDestination,
  RoutingDecision,
} from '../../../../packages/triage/src/followup-routing';
import type {
  ExceptionReason,
  ExceptionTemplateVars,
} from '../../../../packages/triage/src/exceptions';

export type WoundArchetypeKey =
  | 'dfu_tenncare_rides'
  | 'venous_ulcer_medicare_compression'
  | 'surgical_wound_commercial_fast';

/** The follow-up requirement states the edge matrix knows about. */
export type WoundRequirementStatus =
  | 'unbooked'
  | 'booked'
  | 'attended'
  | 'missed'
  | 'waived'
  | 'cancelled';

export interface WoundSimulationActionSpec {
  kind: EpisodeActionRow['kind'];
  actor: EpisodeActionRow['actor'];
  summary: string;
  outcome?: NonNullable<EpisodeActionRow['outcome']>;
  verification?: string;
  ref:
    | 'course'
    | 'coverage'
    | 'escalation'
    | 'routing_primary'
    | 'routing_transport'
    | `visit:${number}`
    | `pending:${string}`;
  reason?: ExceptionReason;
  templateVars?: ExceptionTemplateVars;
  /** Appended to the templated proposed action, e.g. Heather's own note. */
  proposedActionNote?: string;
  promisedToPatientAt?: { dayOffset: number; hour: number; minute: number };
  promiseKeptAt?: { dayOffset: number; hour: number; minute: number };
}

export interface WoundSimulationPendingItemSpec {
  key: string;
  itemType: string;
  status: string;
  resolutionOwner?: 'agent' | 'care_team';
  requiresPatientAction?: boolean;
  resolvedAt?: { dayOffset: number; hour: number; minute: number };
  verifiedAt?: { dayOffset: number; hour: number; minute: number };
}

export interface WoundSimulationTeachBackSpec {
  key: string;
  outcome: 'correct' | 'partial' | 'incorrect';
  required: boolean;
  reTaught?: boolean;
}

export interface WoundSimulationEscalationSpec {
  /** A red-flag key from `clinical/wound_le_pathway.v0.json`. */
  promptType: string;
  level: 'emergency' | 'urgent' | 'moderate';
  verificationState?: 'confirmed' | 'unconfirmed';
  reviewedAt?: { dayOffset: number; hour: number; minute: number };
  dispositionConfirmedVia?: string;
  reviewedByRole?: string;
}

/** One wound-center visit transition inside the 12-week course. */
export interface WoundSimulationVisitSpec {
  visitIndex: number;
  to: WoundRequirementStatus;
  bookedBy?: 'patient_self' | 'coordinator_call' | 'care_team' | 'pre_existing';
  /** The day the visit itself sits on (may differ from the event day). */
  visitDay?: number;
  /**
   * Create the requirement row in its initial `unbooked` state and assert no
   * edge. `unbooked` is where a row starts, so there is nothing to transition
   * from; the edge matrix rightly refuses `unbooked → unbooked`.
   */
  createOnly?: true;
}

/** A rung-3 action: Heather proposes, a named role approves in one tap. */
export interface WoundSimulationProposalSpec {
  key: string;
  kind: 'visit_booking' | 'visit_rebook' | 'ride' | 'supplies' | 'offloading_device';
  approvedByRole: 'care_manager';
  /** Minutes after the proposing event before the approval lands. */
  approvedAfterMinutes: number;
  /** How Heather confirms it actually happened. */
  verification: string;
  /** Which confirmed row the executed proposal writes. */
  executedKind: 'booked' | 'confirmed';
  /** What the proposal is about, in plain words, for the two action rows. */
  subject: string;
  /** Minutes after approval before the verification row lands. */
  verifiedAfterMinutes: number;
  /** Ride proposals count toward `ridesBooked`; supplies toward gaps closed. */
  countsAs?: 'ride' | 'supplies_gap';
}

export interface WoundSimulationEvent {
  id: string;
  dayOffset: number;
  hour: number;
  minute: number;
  /** One plain sentence. No names, no phone numbers, no calendar dates. */
  narrative: string;
  touchpoint?: {
    purpose: string;
    channel: 'call' | 'sms';
    status: 'done' | 'reached' | 'not_reached' | 'skipped' | 'deferred' | 'upcoming';
  };
  actions?: WoundSimulationActionSpec[];
  pendingItems?: WoundSimulationPendingItemSpec[];
  teachBack?: WoundSimulationTeachBackSpec[];
  escalation?: WoundSimulationEscalationSpec;
  visit?: WoundSimulationVisitSpec;
  proposal?: WoundSimulationProposalSpec;
}

export interface WoundEpisodeArchetype {
  key: WoundArchetypeKey;
  label: string;
  patient: {
    initials: string;
    shortId: string;
    language: 'English' | 'Spanish';
    timeZone: string;
    payerRecord: string | null;
    payerSaid: string;
    coverageMatchesRecord: boolean | null;
    isDiabetic: boolean;
    woundType: 'diabetic_foot_ulcer' | 'venous_leg_ulcer' | 'surgical_leg_wound';
  };
  /** Fixed ISO instant. No simulation path reads the wall clock. */
  enrollmentInstant: string;
  dischargeDate: string;
  /**
   * Synthetic discharge whose follow-up line is written so the REAL
   * `deriveRequirementsFromDischarge` matches `WOUND_CHECK_PATTERN` and yields
   * exactly one `wound_check` requirement.
   */
  discharge: DischargeSummaryParsed;
  destinations: FollowupDestination[];
  sdohFlags: Array<'transportation' | 'financial_strain' | 'housing_stability'>;
  hasMedicationsToStart: boolean;
  /** Course visits planned at enrollment, for `visitsPlanned`. */
  visitsPlanned: number;
  /**
   * The day the wound course ended, when the wound center discharged her as
   * healed before day 90. Absent = still in care at the horizon.
   */
  courseEndDay?: number;
  /** Every wound-center visit day in the course, in order, for the weekly view. */
  events: WoundSimulationEvent[];
}

// ---------------------------------------------------------------------------
// Destinations. Fictional simulation fixtures mapped onto the shape the REAL
// router expects. The two wound centers pass through as kind `wound_center` so
// the additive Rule 3a selects one; each NEMT ride line becomes a
// `community_resource` whose label contains "transport", so Rule 7 behaves
// exactly as it does today. The DME supplier and the care manager are used only
// by proposals and are deliberately kept OUT of the routing table.
// ---------------------------------------------------------------------------

const WOUND_ROUTING_DESTINATIONS: FollowupDestination[] = [
  {
    id: 'sim-wound-dest-south-wound-center',
    kind: 'wound_center',
    label: 'South Wound Healing Center',
    specialties: ['wound_care'],
    payerClasses: [],
    schedulingMode: 'coordinator_call',
    phone: '+15550100101',
    priorityOrder: 10,
    isActive: true,
    networkStatus: 'in_network',
  },
  {
    id: 'sim-wound-dest-north-wound-center',
    kind: 'wound_center',
    label: 'North Wound Healing Center',
    specialties: ['wound_care', 'hyperbaric', 'limb_preservation'],
    payerClasses: [],
    schedulingMode: 'coordinator_call',
    phone: '+15550100102',
    priorityOrder: 20,
    isActive: true,
    networkStatus: 'in_network',
  },
  {
    id: 'sim-wound-dest-ride-line-bluecare',
    kind: 'community_resource',
    label: 'TennCare transport ride line (BlueCare, TennCare Select)',
    specialties: [],
    payerClasses: ['medicaid'],
    schedulingMode: 'coordinator_call',
    phone: '+15550100104',
    notes: 'Fictional non-emergency medical transport line.',
    priorityOrder: 10,
    isActive: true,
  },
  {
    id: 'sim-wound-dest-ride-line-uhc-wellpoint',
    kind: 'community_resource',
    label: 'TennCare transport ride line (UnitedHealthcare, Wellpoint)',
    specialties: [],
    payerClasses: ['medicaid'],
    schedulingMode: 'coordinator_call',
    phone: '+15550100105',
    notes: 'Fictional non-emergency medical transport line.',
    priorityOrder: 20,
    isActive: true,
  },
];

const destinations = (): FollowupDestination[] =>
  WOUND_ROUTING_DESTINATIONS.map((destination) => ({
    ...destination,
    specialties: [...destination.specialties],
    payerClasses: [...destination.payerClasses],
  }));

// ---------------------------------------------------------------------------
// Small builders. They keep 12 weeks of scripted events readable without
// hiding any of the data the engine replays.
// ---------------------------------------------------------------------------

/** A weekly check-in call whose red-flag screen was negative. */
function weeklyCall(
  week: number,
  day: number,
  narrative: string,
  extra: Partial<WoundSimulationEvent> = {}
): WoundSimulationEvent {
  return {
    id: `weekly-w${week}`,
    dayOffset: day,
    hour: 14,
    minute: 10,
    narrative,
    touchpoint: { purpose: `wound_weekly_call_w${week}`, channel: 'call', status: 'reached' },
    ...extra,
  };
}

/** A visit that was kept: the requirement row moves booked → attended. */
function visitAttended(
  visitIndex: number,
  day: number,
  narrative: string,
  extra: Partial<WoundSimulationEvent> = {}
): WoundSimulationEvent {
  return {
    id: `visit-${visitIndex}-attended`,
    dayOffset: day,
    hour: 16,
    minute: 30,
    narrative,
    visit: { visitIndex, to: 'attended', bookedBy: 'coordinator_call', visitDay: day },
    actions: [
      {
        kind: 'verified',
        actor: 'heather',
        summary: `Verified attendance at wound-center visit ${visitIndex}.`,
        outcome: 'verified',
        verification: 'Wound center confirmed the visit was kept.',
        ref: `visit:${visitIndex}`,
      },
    ],
    ...extra,
  };
}

/** A visit that was booked ahead of time by the wound-center coordinator. */
function visitBooked(
  visitIndex: number,
  eventDay: number,
  visitDay: number,
  narrative: string
): WoundSimulationEvent {
  return {
    id: `visit-${visitIndex}-booked`,
    dayOffset: eventDay,
    hour: 9,
    minute: 15,
    narrative,
    visit: { visitIndex, to: 'booked', bookedBy: 'coordinator_call', visitDay },
  };
}

// ---------------------------------------------------------------------------
// Archetype 1 — diabetic foot ulcer, TennCare, needs rides.
// ---------------------------------------------------------------------------

const DFU_TENNCARE_RIDES: WoundEpisodeArchetype = {
  key: 'dfu_tenncare_rides',
  label: 'Diabetic foot ulcer · TennCare · needs rides',
  patient: {
    initials: 'DW',
    shortId: 'W101',
    language: 'English',
    timeZone: 'America/Chicago',
    payerRecord: 'Medicaid',
    payerSaid: 'TennCare',
    coverageMatchesRecord: true,
    isDiabetic: true,
    woundType: 'diabetic_foot_ulcer',
  },
  enrollmentInstant: '2026-03-02T15:00:00.000Z', // 09:00 CST, a Monday
  dischargeDate: '2026-03-02',
  discharge: {
    diagnoses: ['Diabetic foot ulcer of the left forefoot'],
    followUp: ['Follow up at the wound care center in about one week for a wound check.'],
    warningSymptoms: [
      'Return for spreading redness, new drainage or a bad smell.',
      'Return for fever or chills.',
      'Return for a cold, pale or dusky foot.',
    ],
    rawText: 'SIMULATION ONLY — fictional diabetic foot ulcer discharge summary.',
    extractedAt: '2026-03-02T15:00:00.000Z',
  },
  destinations: destinations(),
  sdohFlags: ['transportation'],
  hasMedicationsToStart: false,
  visitsPlanned: 12,
  events: [
    {
      id: 'bedside-intro',
      dayOffset: 0,
      hour: 9,
      minute: 20,
      narrative: 'D0 — Heather met the patient at the bedside and explained the wound follow-up plan.',
      touchpoint: { purpose: 'wound_bedside_intro', channel: 'call', status: 'done' },
      actions: [
        {
          kind: 'explained',
          actor: 'heather',
          summary: 'Explained the twelve-week wound follow-up plan at the bedside.',
          outcome: 'done',
          ref: 'course',
        },
        {
          kind: 'routed',
          actor: 'heather',
          summary: 'Routed the wound check using the real payer-aware routing decision.',
          outcome: 'done',
          ref: 'routing_primary',
        },
      ],
    },
    {
      id: 'propose-visit-1',
      dayOffset: 0,
      hour: 9,
      minute: 40,
      narrative: 'D0 — No wound-center visit was booked at discharge, so Heather proposed the earliest slot.',
      proposal: {
        key: 'visit1',
        kind: 'visit_booking',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 25,
        verification: 'Wound center confirmed the visit time and it was read back to her.',
        executedKind: 'booked',
        subject: 'the first wound-center visit within one week',
        verifiedAfterMinutes: 20,
      },
      visit: { visitIndex: 1, to: 'booked', bookedBy: 'coordinator_call', visitDay: 6 },
    },
    {
      id: 'propose-ride-1',
      dayOffset: 0,
      hour: 10,
      minute: 30,
      narrative: 'D0 — She has no car, so Heather proposed a plan ride for the first visit.',
      proposal: {
        key: 'ride1',
        kind: 'ride',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 20,
        verification: 'Ride confirmation number read back to her.',
        executedKind: 'booked',
        subject: 'a plan ride to the first wound-center visit',
        verifiedAfterMinutes: 25,
        countsAs: 'ride',
      },
    },
    {
      id: 'propose-supplies-1',
      dayOffset: 0,
      hour: 11,
      minute: 5,
      narrative: 'D0 — No dressings at home, so Heather proposed a supplier order to her address.',
      proposal: {
        key: 'supplies1',
        kind: 'supplies',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 15,
        verification: 'She said the supplies were in the house.',
        executedKind: 'confirmed',
        subject: 'a dressing supply order delivered to her home',
        verifiedAfterMinutes: 1_620, // next morning
        countsAs: 'supplies_gap',
      },
    },
    {
      id: 'confirm-sms',
      dayOffset: 1,
      hour: 10,
      minute: 0,
      narrative: 'D1 — Confirmation text with the visit and the ride pickup time.',
      touchpoint: { purpose: 'wound_visit_confirm_sms', channel: 'sms', status: 'done' },
      actions: [
        {
          kind: 'texted',
          actor: 'heather',
          summary: 'Texted the visit time, the place and the ride pickup time.',
          outcome: 'done',
          ref: 'visit:1',
        },
      ],
    },
    {
      id: 'day2-call',
      dayOffset: 2,
      hour: 10,
      minute: 15,
      narrative: 'D2 — Screening call: no red flags, supplies confirmed in the house, teach-back done.',
      touchpoint: { purpose: 'wound_day2_call', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'confirmed',
          actor: 'heather',
          summary: 'Screened every wound red flag in plain words; none were present.',
          outcome: 'verified',
          verification: 'She answered each screening question.',
          ref: 'course',
        },
        {
          kind: 'explained',
          actor: 'heather',
          summary:
            'Re-taught what to do if the dressing gets wet, using the wound center instructions, and heard it back correctly.',
          outcome: 'verified',
          ref: 'course',
        },
      ],
      teachBack: [
        { key: 'dressing_change', outcome: 'partial', required: true, reTaught: true },
        { key: 'dressing_change', outcome: 'correct', required: true },
        { key: 'offloading', outcome: 'correct', required: true },
        { key: 'when_to_call', outcome: 'correct', required: true },
        { key: 'next_visit_and_ride', outcome: 'correct', required: true },
      ],
    },
    {
      id: 'reminder-day-before',
      dayOffset: 5,
      hour: 17,
      minute: 0,
      narrative: 'D5 — Day-before reminder with the pickup time.',
      touchpoint: { purpose: 'wound_visit_reminder_day_before', channel: 'sms', status: 'done' },
      actions: [
        {
          kind: 'texted',
          actor: 'heather',
          summary: 'Texted the day-before visit reminder with the ride pickup time.',
          outcome: 'done',
          ref: 'visit:1',
        },
      ],
    },
    visitAttended(1, 6, 'D6 — Visit 1 was kept; the wound center confirmed it.'),
    visitBooked(2, 6, 13, 'D6 — Visit 2 was booked at the wound center before she left.'),
    weeklyCall(2, 13, 'W2 — Weekly call: screen negative, supplies fine, next visit and ride confirmed.'),
    visitAttended(2, 13, 'D13 — Visit 2 was kept.'),
    visitBooked(3, 13, 20, 'D13 — Visit 3 was booked at the wound center.'),
    weeklyCall(3, 20, 'W3 — Weekly call: screen negative.'),
    visitAttended(3, 20, 'D20 — Visit 3 was kept.'),
    visitBooked(4, 20, 27, 'D20 — Visit 4 was booked at the wound center.'),
    weeklyCall(4, 27, 'W4 — Weekly call: screen negative.'),
    visitAttended(4, 27, 'D27 — Visit 4 was kept.'),
    visitBooked(5, 27, 34, 'D27 — Visit 5 was booked at the wound center.'),
    weeklyCall(5, 34, 'W5 — Weekly call: she was running out of dressings before the next delivery.', {
      actions: [
        {
          kind: 'found',
          actor: 'heather',
          summary: 'Found that the dressing supplies would run out within three days.',
          outcome: 'done',
          ref: 'pending:supplies2',
        },
      ],
    }),
    {
      id: 'propose-supplies-2',
      dayOffset: 34,
      hour: 14,
      minute: 40,
      narrative: 'W5 — Heather proposed a supply reorder; the care manager approved it in one tap.',
      proposal: {
        key: 'supplies2',
        kind: 'supplies',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 30,
        verification: 'She confirmed the reorder arrived.',
        executedKind: 'confirmed',
        subject: 'a dressing supply reorder to her home',
        verifiedAfterMinutes: 2_760, // delivered and confirmed two days later
        countsAs: 'supplies_gap',
      },
    },
    visitAttended(5, 34, 'D34 — Visit 5 was kept.'),
    visitBooked(6, 34, 41, 'D34 — Visit 6 was booked at the wound center.'),
    weeklyCall(6, 41, 'W6 — Weekly call: screen negative.'),
    visitAttended(6, 41, 'D41 — Visit 6 was kept.'),
    visitBooked(7, 41, 48, 'D41 — Visit 7 was booked at the wound center.'),
    {
      id: 'week7-infection',
      dayOffset: 48,
      hour: 14,
      minute: 10,
      narrative:
        'W7 — She said the skin around the sore was redder and puffy; Heather raised a same-day concern.',
      touchpoint: { purpose: 'wound_weekly_call_w7', channel: 'call', status: 'reached' },
      escalation: {
        promptType: 'infection_local',
        level: 'urgent',
        verificationState: 'confirmed',
        reviewedAt: { dayOffset: 48, hour: 15, minute: 20 },
        dispositionConfirmedVia: 'care_team',
        reviewedByRole: 'care_manager',
      },
      actions: [
        {
          kind: 'paged',
          actor: 'heather',
          summary:
            'Raised a same-day concern for new spreading redness and warmth around the wound, and told her the care team would call her today.',
          outcome: 'verified',
          verification: 'Care manager acknowledged the same calendar day.',
          ref: 'escalation',
        },
      ],
    },
    visitAttended(7, 48, 'D48 — Visit 7 was kept and the wound was looked at the same week.'),
    visitBooked(8, 48, 55, 'D48 — Visit 8 was booked at the wound center.'),
    weeklyCall(8, 55, 'W8 — Weekly call: the redness had settled and the screen was negative.'),
    visitAttended(8, 55, 'D55 — Visit 8 was kept.'),
    visitBooked(9, 55, 62, 'D55 — Visit 9 was booked at the wound center.'),
    {
      id: 'visit-9-missed',
      dayOffset: 62,
      hour: 16,
      minute: 30,
      narrative: 'W9 — Visit 9 was missed: the ride never came.',
      visit: { visitIndex: 9, to: 'missed', visitDay: 62 },
      actions: [
        {
          kind: 'found',
          actor: 'heather',
          summary: 'Found that visit nine was missed because the ride never arrived.',
          outcome: 'done',
          ref: 'visit:9',
        },
      ],
    },
    {
      id: 'missed-outreach',
      dayOffset: 62,
      hour: 17,
      minute: 5,
      narrative:
        'W9 — Same day, Heather reached her, screened for red flags, and proposed a new visit and a new ride.',
      touchpoint: { purpose: 'wound_missed_visit_outreach', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'confirmed',
          actor: 'heather',
          summary: 'Screened every red flag after the missed visit; none were present.',
          outcome: 'verified',
          verification: 'She answered each screening question.',
          ref: 'visit:9',
        },
      ],
    },
    {
      id: 'propose-rebook-9',
      dayOffset: 62,
      hour: 17,
      minute: 30,
      narrative: 'W9 — Heather proposed a rebook within the week plus a ride; approved in one tap.',
      visit: { visitIndex: 9, to: 'unbooked', visitDay: 62 },
      proposal: {
        key: 'rebook9',
        kind: 'visit_rebook',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 35,
        verification: 'Wound center confirmed the new time and it was read back to her.',
        executedKind: 'booked',
        subject: 'a replacement wound-center visit within seven days',
        verifiedAfterMinutes: 30,
      },
    },
    {
      id: 'propose-ride-9',
      dayOffset: 62,
      hour: 18,
      minute: 10,
      narrative: 'W9 — A replacement ride was proposed with the required lead time and approved.',
      proposal: {
        key: 'ride9',
        kind: 'ride',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 20,
        verification: 'Ride confirmation number read back to her.',
        executedKind: 'booked',
        subject: 'a replacement plan ride to the rebooked visit',
        verifiedAfterMinutes: 30,
        countsAs: 'ride',
      },
    },
    visitBooked(9, 63, 66, 'D63 — The replacement visit was booked for later in the same week.'),
    visitAttended(9, 66, 'D66 — The rebooked visit 9 was kept, four days after the miss.'),
    visitBooked(10, 66, 69, 'D66 — Visit 10 was booked at the wound center.'),
    weeklyCall(10, 69, 'W10 — Weekly call: screen negative.'),
    visitAttended(10, 69, 'D69 — Visit 10 was kept.'),
    visitBooked(11, 69, 76, 'D69 — Visit 11 was booked at the wound center.'),
    weeklyCall(11, 76, 'W11 — Weekly call: screen negative.'),
    visitAttended(11, 76, 'D76 — Visit 11 was kept.'),
    visitBooked(12, 76, 83, 'D76 — Visit 12 was booked at the wound center.'),
    weeklyCall(12, 83, 'W12 — Weekly call: screen negative and the wound was nearly closed.'),
    visitAttended(12, 83, 'D83 — Visit 12 was kept.'),
    {
      id: 'wrap-call',
      dayOffset: 90,
      hour: 14,
      minute: 0,
      narrative: 'D90 — Wrap call: she said the wound center told her it had closed.',
      touchpoint: { purpose: 'wound_course_wrap_call', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'closed',
          actor: 'heather',
          summary: 'Closed the twelve-week course after she said the wound center called it closed.',
          outcome: 'done',
          ref: 'course',
        },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// Archetype 2 — venous leg ulcer, Medicare, compression teach-back, two misses.
// ---------------------------------------------------------------------------

const VENOUS_ULCER_MEDICARE_COMPRESSION: WoundEpisodeArchetype = {
  key: 'venous_ulcer_medicare_compression',
  label: 'Venous leg ulcer · Medicare · compression teach-back',
  patient: {
    initials: 'RB',
    shortId: 'W202',
    language: 'English',
    timeZone: 'America/Chicago',
    payerRecord: 'Medicare',
    payerSaid: 'Medicare',
    coverageMatchesRecord: true,
    isDiabetic: false,
    woundType: 'venous_leg_ulcer',
  },
  enrollmentInstant: '2026-04-06T14:00:00.000Z', // 09:00 CDT, a Monday
  dischargeDate: '2026-04-06',
  discharge: {
    diagnoses: ['Venous leg ulcer of the right lower leg'],
    followUp: ['Follow up at the wound care center within one week for a wound check.'],
    warningSymptoms: [
      'Return for spreading redness or new drainage.',
      'Return for fever or chills.',
      'Return if the ulcer looks bigger or deeper.',
    ],
    rawText: 'SIMULATION ONLY — fictional venous leg ulcer discharge summary.',
    extractedAt: '2026-04-06T14:00:00.000Z',
  },
  destinations: destinations(),
  sdohFlags: [],
  hasMedicationsToStart: false,
  visitsPlanned: 12,
  events: [
    {
      id: 'bedside-intro',
      dayOffset: 0,
      hour: 9,
      minute: 20,
      narrative: 'D0 — Heather met her at the bedside and explained the twelve-week plan.',
      touchpoint: { purpose: 'wound_bedside_intro', channel: 'call', status: 'done' },
      actions: [
        {
          kind: 'explained',
          actor: 'heather',
          summary: 'Explained the twelve-week wound follow-up plan at the bedside.',
          outcome: 'done',
          ref: 'course',
        },
        {
          kind: 'routed',
          actor: 'heather',
          summary: 'Routed the wound check using the real payer-aware routing decision.',
          outcome: 'done',
          ref: 'routing_primary',
        },
      ],
    },
    {
      id: 'propose-visit-1',
      dayOffset: 0,
      hour: 9,
      minute: 45,
      narrative: 'D0 — Heather proposed the first wound-center slot; the care manager approved it.',
      proposal: {
        key: 'visit1',
        kind: 'visit_booking',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 20,
        verification: 'Wound center confirmed the visit time and it was read back to her.',
        executedKind: 'booked',
        subject: 'the first wound-center visit within one week',
        verifiedAfterMinutes: 25,
      },
      visit: { visitIndex: 1, to: 'booked', bookedBy: 'coordinator_call', visitDay: 7 },
    },
    {
      id: 'propose-supplies-1',
      dayOffset: 0,
      hour: 10,
      minute: 40,
      narrative: 'D0 — Compression supplies were proposed and delivered to her home.',
      proposal: {
        key: 'supplies1',
        kind: 'supplies',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 20,
        verification: 'She said the compression supplies were in the house.',
        executedKind: 'confirmed',
        subject: 'a compression supply order delivered to her home',
        verifiedAfterMinutes: 1_640,
        countsAs: 'supplies_gap',
      },
    },
    {
      id: 'confirm-sms',
      dayOffset: 1,
      hour: 10,
      minute: 0,
      narrative: 'D1 — Confirmation text with the visit time and who is driving her.',
      touchpoint: { purpose: 'wound_visit_confirm_sms', channel: 'sms', status: 'done' },
      actions: [
        {
          kind: 'texted',
          actor: 'heather',
          summary: 'Texted the visit time, the place and who is driving her.',
          outcome: 'done',
          ref: 'visit:1',
        },
      ],
    },
    {
      id: 'day2-call',
      dayOffset: 2,
      hour: 10,
      minute: 30,
      narrative:
        'D2 — Screening call: no red flags, but the compression teach-back was wrong and had to be re-taught.',
      touchpoint: { purpose: 'wound_day2_call', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'confirmed',
          actor: 'heather',
          summary: 'Screened every wound red flag in plain words; none were present.',
          outcome: 'verified',
          verification: 'She answered each screening question.',
          ref: 'course',
        },
        {
          kind: 'explained',
          actor: 'heather',
          summary:
            'Re-taught the compression wrap and leg raising using the wound center instructions, and heard it back correctly.',
          outcome: 'verified',
          ref: 'course',
        },
      ],
      teachBack: [
        { key: 'compression_and_elevation', outcome: 'incorrect', required: true, reTaught: true },
        { key: 'compression_and_elevation', outcome: 'correct', required: true },
        { key: 'when_to_call', outcome: 'correct', required: true },
        { key: 'next_visit_and_ride', outcome: 'correct', required: true },
      ],
    },
    visitAttended(1, 7, 'D7 — Visit 1 was kept.'),
    visitBooked(2, 7, 14, 'D7 — Visit 2 was booked at the wound center.'),
    weeklyCall(2, 14, 'W2 — Weekly call: screen negative.'),
    visitAttended(2, 14, 'D14 — Visit 2 was kept.'),
    visitBooked(3, 14, 21, 'D14 — Visit 3 was booked at the wound center.'),
    {
      id: 'week3-worse',
      dayOffset: 21,
      hour: 14,
      minute: 10,
      narrative: 'W3 — She said the ulcer looked deeper; Heather raised a same-day concern.',
      touchpoint: { purpose: 'wound_weekly_call_w3', channel: 'call', status: 'reached' },
      escalation: {
        promptType: 'wound_worse',
        level: 'urgent',
        verificationState: 'confirmed',
        reviewedAt: { dayOffset: 21, hour: 15, minute: 40 },
        dispositionConfirmedVia: 'care_team',
        reviewedByRole: 'care_manager',
      },
      actions: [
        {
          kind: 'paged',
          actor: 'heather',
          summary:
            'Raised a same-day concern that the ulcer looked bigger and deeper, and told her the care team would call her today.',
          outcome: 'verified',
          verification: 'Care manager acknowledged the same calendar day.',
          ref: 'escalation',
        },
      ],
    },
    visitAttended(3, 21, 'D21 — Visit 3 was kept and the wound was looked at the same day.'),
    visitBooked(4, 21, 28, 'D21 — Visit 4 was booked at the wound center.'),
    weeklyCall(4, 28, 'W4 — Weekly call: screen negative.'),
    visitAttended(4, 28, 'D28 — Visit 4 was kept.'),
    visitBooked(5, 28, 35, 'D28 — Visit 5 was booked at the wound center.'),
    weeklyCall(5, 35, 'W5 — Weekly call: screen negative.'),
    visitAttended(5, 35, 'D35 — Visit 5 was kept.'),
    visitBooked(6, 35, 42, 'D35 — Visit 6 was booked at the wound center.'),
    weeklyCall(6, 42, 'W6 — Weekly call: screen negative.'),
    visitAttended(6, 42, 'D42 — Visit 6 was kept.'),
    visitBooked(7, 42, 49, 'D42 — Visit 7 was booked at the wound center.'),
    weeklyCall(7, 49, 'W7 — Weekly call: screen negative.'),
    {
      id: 'visit-7-missed',
      dayOffset: 49,
      hour: 16,
      minute: 30,
      narrative: 'W7 — Visit 7 was missed: her knee gave out on the stairs and she could not get down.',
      visit: { visitIndex: 7, to: 'missed', visitDay: 49 },
      actions: [
        {
          kind: 'found',
          actor: 'heather',
          summary: 'Found that visit seven was missed because she could not manage the stairs alone.',
          outcome: 'done',
          ref: 'visit:7',
        },
      ],
    },
    {
      id: 'missed-outreach-7',
      dayOffset: 49,
      hour: 17,
      minute: 10,
      narrative: 'W7 — Same day, Heather reached her, screened for red flags and proposed a rebook.',
      touchpoint: { purpose: 'wound_missed_visit_outreach', channel: 'call', status: 'reached' },
      visit: { visitIndex: 7, to: 'unbooked', visitDay: 49 },
      actions: [
        {
          kind: 'confirmed',
          actor: 'heather',
          summary: 'Screened every red flag after the missed visit; none were present.',
          outcome: 'verified',
          verification: 'She answered each screening question.',
          ref: 'visit:7',
        },
      ],
    },
    {
      id: 'propose-rebook-7',
      dayOffset: 49,
      hour: 17,
      minute: 40,
      narrative: 'W7 — A replacement visit was proposed and approved in one tap.',
      proposal: {
        key: 'rebook7',
        kind: 'visit_rebook',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 30,
        verification: 'Wound center confirmed the new time and it was read back to her.',
        executedKind: 'booked',
        subject: 'a replacement wound-center visit within seven days',
        verifiedAfterMinutes: 25,
      },
    },
    visitBooked(7, 50, 53, 'D50 — The replacement visit was booked for later in the same week.'),
    visitAttended(7, 53, 'D53 — The rebooked visit 7 was kept, four days after the miss.'),
    visitBooked(8, 53, 56, 'D53 — Visit 8 was booked at the wound center.'),
    {
      id: 'visit-8-missed',
      dayOffset: 56,
      hour: 16,
      minute: 30,
      narrative:
        'W8 — Visit 8 was missed as well: the neighbour who used to help her down the stairs has moved away.',
      visit: { visitIndex: 8, to: 'missed', visitDay: 56 },
      actions: [
        {
          kind: 'found',
          actor: 'heather',
          summary:
            'Found a second missed visit: the neighbour who helped her down the stairs has moved away.',
          outcome: 'done',
          ref: 'visit:8',
        },
      ],
    },
    {
      id: 'missed-twice-handoff',
      dayOffset: 56,
      hour: 17,
      minute: 15,
      narrative:
        'W8 — Two misses in the course: Heather could not close it alone and handed it to the care team the same day.',
      touchpoint: { purpose: 'wound_missed_visit_outreach', channel: 'call', status: 'reached' },
      // The REAL edge matrix allows missed → unbooked only; the visit returns to
      // the unbooked pool before the care team can rebook it.
      visit: { visitIndex: 8, to: 'unbooked', visitDay: 56 },
      pendingItems: [
        {
          key: 'missed_twice',
          itemType: 'missed_visit_twice_care_team_review',
          status: 'completed',
          resolutionOwner: 'care_team',
          requiresPatientAction: false,
          resolvedAt: { dayOffset: 60, hour: 11, minute: 30 },
        },
      ],
      actions: [
        {
          kind: 'handoff',
          actor: 'heather',
          summary:
            'Handed a second missed visit in the course to the care team, with the stair and helper barrier written down.',
          outcome: 'pending_verification',
          ref: 'pending:missed_twice',
          reason: 'missed_twice',
          proposedActionNote:
            'Also ask social work about a door-to-door, wheelchair-accessible ride.',
          promisedToPatientAt: { dayOffset: 56, hour: 17, minute: 15 },
          promiseKeptAt: { dayOffset: 60, hour: 11, minute: 30 },
        },
      ],
    },
    {
      id: 'care-team-closes-handoff',
      dayOffset: 60,
      hour: 11,
      minute: 30,
      narrative: 'W8 — The care team arranged a door-to-door, wheelchair-accessible ride.',
      actions: [
        {
          kind: 'booked',
          actor: 'navigator',
          summary: 'Arranged a door-to-door, wheelchair-accessible ride for the remaining visits.',
          outcome: 'verified',
          verification: 'Ride vendor confirmed the standing pickup.',
          ref: 'pending:missed_twice',
        },
      ],
    },
    visitBooked(8, 60, 63, 'D60 — Visit 8 was rebooked once the accessible ride was in place.'),
    visitAttended(8, 63, 'D63 — Visit 8 was kept with the accessible ride, seven days after the second miss.'),
    visitBooked(9, 63, 70, 'D63 — Visit 9 was booked at the wound center.'),
    weeklyCall(10, 70, 'W10 — Weekly call: screen negative and the ride worked.'),
    visitAttended(9, 70, 'D70 — Visit 9 was kept.'),
    visitBooked(10, 70, 77, 'D70 — Visit 10 was booked at the wound center.'),
    weeklyCall(11, 77, 'W11 — Weekly call: screen negative.'),
    visitAttended(10, 77, 'D77 — Visit 10 was kept.'),
    visitBooked(11, 77, 84, 'D77 — Visit 11 was booked at the wound center.'),
    weeklyCall(12, 84, 'W12 — Weekly call: screen negative.'),
    visitAttended(11, 84, 'D84 — Visit 11 was kept.'),
    {
      id: 'visit-12-pending',
      dayOffset: 84,
      hour: 17,
      minute: 0,
      narrative:
        'D84 — Visit 12 falls past the twelve-week window and the wound center had not given a time yet.',
      // Deliberately left UNBOOKED at day 90: she is still in care, and this is
      // the one item the ledger honestly counts as open at the course end. The
      // row is created here and never transitions — `unbooked` is where a
      // requirement row starts, so there is no edge to assert.
      visit: { visitIndex: 12, to: 'unbooked', visitDay: 91, createOnly: true },
    },
    {
      id: 'wrap-call',
      dayOffset: 90,
      hour: 14,
      minute: 0,
      narrative:
        'D90 — Wrap call: the ulcer is smaller but she is still in care, with one visit still to be scheduled.',
      touchpoint: { purpose: 'wound_course_wrap_call', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'confirmed',
          actor: 'heather',
          summary:
            'Confirmed she is still in wound care, with the next visit still to be scheduled by the wound center.',
          outcome: 'verified',
          verification: 'She read back what she is waiting for.',
          ref: 'course',
        },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// Archetype 3 — slow-healing surgical leg wound, commercial, straightforward.
// ---------------------------------------------------------------------------

const SURGICAL_WOUND_COMMERCIAL_FAST: WoundEpisodeArchetype = {
  key: 'surgical_wound_commercial_fast',
  label: 'Slow-healing surgical leg wound · commercial · straightforward',
  patient: {
    initials: 'TM',
    shortId: 'W303',
    language: 'English',
    timeZone: 'America/Chicago',
    payerRecord: 'commercial',
    payerSaid: 'employer plan',
    coverageMatchesRecord: true,
    isDiabetic: false,
    woundType: 'surgical_leg_wound',
  },
  enrollmentInstant: '2026-05-04T14:00:00.000Z', // 09:00 CDT, a Monday
  dischargeDate: '2026-05-04',
  discharge: {
    diagnoses: ['Slow-healing surgical wound of the left lower leg'],
    followUp: ['Follow up at the wound care center in three to five days for a wound check.'],
    warningSymptoms: [
      'Return for spreading redness, new drainage or a bad smell.',
      'Return for fever or chills.',
    ],
    rawText: 'SIMULATION ONLY — fictional surgical leg wound discharge summary.',
    extractedAt: '2026-05-04T14:00:00.000Z',
  },
  destinations: destinations(),
  sdohFlags: [],
  hasMedicationsToStart: false,
  visitsPlanned: 9,
  // The wound center discharged him as healed on day 60; cadence is measured to
  // that course end, not to day 90.
  courseEndDay: 60,
  events: [
    {
      id: 'bedside-intro',
      dayOffset: 0,
      hour: 9,
      minute: 20,
      narrative: 'D0 — Heather met him at the bedside and explained the wound follow-up plan.',
      touchpoint: { purpose: 'wound_bedside_intro', channel: 'call', status: 'done' },
      actions: [
        {
          kind: 'explained',
          actor: 'heather',
          summary: 'Explained the wound follow-up plan at the bedside.',
          outcome: 'done',
          ref: 'course',
        },
        {
          kind: 'routed',
          actor: 'heather',
          summary: 'Routed the wound check using the real payer-aware routing decision.',
          outcome: 'done',
          ref: 'routing_primary',
        },
      ],
    },
    {
      id: 'propose-visit-1',
      dayOffset: 0,
      hour: 9,
      minute: 50,
      narrative: 'D0 — Heather proposed the earliest wound-center slot; approved in one tap.',
      proposal: {
        key: 'visit1',
        kind: 'visit_booking',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 15,
        verification: 'Wound center confirmed the visit time and it was read back to him.',
        executedKind: 'booked',
        subject: 'the first wound-center visit within four days',
        verifiedAfterMinutes: 20,
      },
      visit: { visitIndex: 1, to: 'booked', bookedBy: 'coordinator_call', visitDay: 4 },
    },
    {
      id: 'propose-supplies-1',
      dayOffset: 0,
      hour: 10,
      minute: 35,
      narrative: 'D0 — Dressing supplies were proposed and delivered to his home.',
      proposal: {
        key: 'supplies1',
        kind: 'supplies',
        approvedByRole: 'care_manager',
        approvedAfterMinutes: 15,
        verification: 'He said the supplies were in the house.',
        executedKind: 'confirmed',
        subject: 'a dressing supply order delivered to his home',
        verifiedAfterMinutes: 1_645,
        countsAs: 'supplies_gap',
      },
    },
    {
      id: 'confirm-sms',
      dayOffset: 1,
      hour: 10,
      minute: 0,
      narrative: 'D1 — Confirmation text with the visit time and place.',
      touchpoint: { purpose: 'wound_visit_confirm_sms', channel: 'sms', status: 'done' },
      actions: [
        {
          kind: 'texted',
          actor: 'heather',
          summary: 'Texted the visit time and the place.',
          outcome: 'done',
          ref: 'visit:1',
        },
      ],
    },
    {
      id: 'day2-call',
      dayOffset: 2,
      hour: 10,
      minute: 20,
      narrative: 'D2 — Screening call: no red flags, supplies in the house, teach-back correct first time.',
      touchpoint: { purpose: 'wound_day2_call', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'confirmed',
          actor: 'heather',
          summary: 'Screened every wound red flag in plain words; none were present.',
          outcome: 'verified',
          verification: 'He answered each screening question.',
          ref: 'course',
        },
      ],
      teachBack: [
        { key: 'dressing_change', outcome: 'correct', required: true },
        { key: 'when_to_call', outcome: 'correct', required: true },
        { key: 'next_visit_and_ride', outcome: 'correct', required: true },
      ],
    },
    visitAttended(1, 4, 'D4 — Visit 1 was kept on day four.'),
    visitBooked(2, 4, 11, 'D4 — Visit 2 was booked at the wound center.'),
    weeklyCall(2, 11, 'W2 — Weekly call: screen negative.'),
    visitAttended(2, 11, 'D11 — Visit 2 was kept.'),
    visitBooked(3, 11, 18, 'D11 — Visit 3 was booked at the wound center.'),
    weeklyCall(3, 18, 'W3 — Weekly call: screen negative.'),
    visitAttended(3, 18, 'D18 — Visit 3 was kept.'),
    visitBooked(4, 18, 25, 'D18 — Visit 4 was booked at the wound center.'),
    weeklyCall(4, 25, 'W4 — Weekly call: screen negative.'),
    visitAttended(4, 25, 'D25 — Visit 4 was kept.'),
    visitBooked(5, 25, 32, 'D25 — Visit 5 was booked at the wound center.'),
    weeklyCall(5, 32, 'W5 — Weekly call: screen negative.'),
    visitAttended(5, 32, 'D32 — Visit 5 was kept.'),
    visitBooked(6, 32, 39, 'D32 — Visit 6 was booked at the wound center.'),
    weeklyCall(6, 39, 'W6 — Weekly call: screen negative and the wound was closing steadily.'),
    visitAttended(6, 39, 'D39 — Visit 6 was kept.'),
    visitBooked(7, 39, 46, 'D39 — Visit 7 was booked at the wound center.'),
    weeklyCall(7, 46, 'W7 — Weekly call: screen negative.'),
    visitAttended(7, 46, 'D46 — Visit 7 was kept.'),
    visitBooked(8, 46, 53, 'D46 — Visit 8 was booked at the wound center.'),
    weeklyCall(8, 53, 'W8 — Weekly call: screen negative.'),
    visitAttended(8, 53, 'D53 — Visit 8 was kept.'),
    visitBooked(9, 53, 60, 'D53 — Visit 9 was booked at the wound center.'),
    weeklyCall(9, 60, 'W9 — Weekly call: the wound center said the wound had healed.'),
    visitAttended(
      9,
      60,
      'D60 — Visit 9 was kept and the wound center discharged him from wound care as healed.'
    ),
    {
      id: 'wrap-call',
      dayOffset: 90,
      hour: 14,
      minute: 0,
      narrative: 'D90 — Wrap call: the wound is still closed and he needs no further wound visits.',
      touchpoint: { purpose: 'wound_course_wrap_call', channel: 'call', status: 'reached' },
      actions: [
        {
          kind: 'closed',
          actor: 'heather',
          summary: 'Closed the course after he confirmed the wound stayed healed and care had ended.',
          outcome: 'done',
          ref: 'course',
        },
      ],
    },
  ],
};

export const WOUND_EPISODE_ARCHETYPES: Record<WoundArchetypeKey, WoundEpisodeArchetype> = {
  dfu_tenncare_rides: DFU_TENNCARE_RIDES,
  venous_ulcer_medicare_compression: VENOUS_ULCER_MEDICARE_COMPRESSION,
  surgical_wound_commercial_fast: SURGICAL_WOUND_COMMERCIAL_FAST,
};

/** Type-only marker documenting that routing decisions are produced by the engine. */
export type WoundArchetypeRoutingDecision = RoutingDecision;
