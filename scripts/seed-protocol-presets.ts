/**
 * Seed Protocol Presets
 * Creates the relevant Care Journey protocols in the database
 *
 * Active Protocols:
 * 1. CTP Home Visit: Day-Before Confirmation (Confirm/Cancel/Reschedule)
 * 2. CTP Labs: Lab Order Notification (Immediate)
 * 3. HF Post-Discharge Cascade: Standard / High / Low tiers
 *    [presetKeys: hf_postdischarge_standard | hf_postdischarge_high | hf_postdischarge_low]
 * 4. TCM Post-Discharge: Initial 2-Business-Day Outreach [presetKey: tcm_post_discharge_initial_outreach]
 * 5. ED Discharge: 3-Day Follow-Up (default auto-enroll journey) [presetKey: ed_discharge_3day]
 *
 * Deprecated (deactivated on every run): the single-day HF Day-3 preset
 * [ctp_symptom_followup] — superseded by the tiered cascade.
 */

import 'dotenv/config';
import { protocolTemplateRepository } from '../packages/storage/src/repositories/protocol-template-repository';
import {
  buildCallZeroTouchpoint,
  ED_INTRO_CHECKLIST,
  ENROLLMENT_FIRST_CALL_DELAY_MINUTES,
  WOUND_CARE_VARIANT,
} from '../packages/storage/src/lib/call-zero-touchpoint';
import { createLogger } from '../packages/common/src/logger';
// Day 1 check-in SMS, shared by both arms and the generic transitions lane.
import { ED_PILOT_DAY1_SMS } from '../apps/api/src/lib/care-team-sms';

const logger = createLogger('seed-protocol-presets');

/** Shared escalation rule for both ED pilot arms. */
const edPilotEscalationRules = {
  max_attempts: 2,
  attempt_window_days: 1,
  on_exhausted: {
    action: 'create_escalation',
    reason:
      'Unable to reach patient during the ED pilot follow-up after repeated attempts. Study team review required.',
  },
};

/** The 7-day tail both WCM study arms share (Day 1 SMS, Day 2 call, Day 7 wrap-up). */
export const edPilotFollowUpTouchpoints = (startSortOrder: number) => [
  {
    dayOffset: 1,
    minuteOffset: 0, // 9:00am
    timeOfDay: 'morning' as const,
    channel: 'sms' as const,
    purpose: 'ed_day1_checkin_sms',
    checklistItems: [],
    messageTemplate: ED_PILOT_DAY1_SMS,
    sortOrder: startSortOrder,
  },
  {
    dayOffset: 2,
    minuteOffset: 60, // 10:00am
    timeOfDay: 'morning' as const,
    channel: 'call' as const,
    purpose: 'ed_day2_checkin_call',
    checklistItems: [
      {
        key: 'ed_identity_verified_day2',
        label: 'Patient identity verified (name/DOB)',
        required: true,
      },
      {
        key: 'ed_symptom_screen_day2',
        label: 'Symptoms screened against diagnosis red flags and expected course',
        required: true,
      },
      {
        key: 'ed_reteach_incomplete_items',
        label: 'Teach-back items not yet correct were re-taught',
        required: true,
      },
      {
        key: 'ed_followup_progress_day2',
        label: 'Follow-up appointment progress checked',
        required: false,
      },
      {
        key: 'ed_care_team_summary_day2',
        label: 'Structured summary sent to care team',
        required: true,
      },
    ],
    promptOverride: `This is the Day 2 check-in call after the patient's ED discharge.

Goals:
1. Verify identity (name/DOB).
2. Screen how they are doing against their diagnosis's red flags AND its expected course — the expected course matters as much as the red flags, because "this is normal for day two" is often the most useful thing you can tell them.
3. Re-teach ONLY the teach-back items they have not already gotten right; items already answered correctly are not re-elicited (the clinical context block handles this for you).
4. Check whether the follow-up appointment has been booked or attended, and capture any barrier.
5. Escalate per the red-flag tiers if anything reported warrants it.
6. Send a structured summary to the care team.`,
    sortOrder: startSortOrder + 1,
  },
  {
    dayOffset: 7,
    minuteOffset: 60, // 10:00am
    timeOfDay: 'morning' as const,
    channel: 'call' as const,
    purpose: 'ed_day7_wrap_call',
    checklistItems: [
      {
        key: 'ed_identity_verified_day7',
        label: 'Patient identity verified (name/DOB)',
        required: true,
      },
      {
        key: 'ed_followup_outcome',
        label: 'Follow-up appointment booked/attended outcome captured',
        required: true,
      },
      {
        key: 'ed_adherence_checked',
        label: 'Medication adherence checked (antibiotics arm)',
        required: false,
      },
      {
        key: 'ed_final_comprehension_recheck',
        label: 'Final comprehension re-check completed',
        required: true,
      },
      {
        key: 'ed_sus_survey_collected',
        label: 'SUS satisfaction survey collected',
        required: false,
      },
      {
        key: 'ed_care_team_summary_day7',
        label: 'Structured summary sent to care team',
        required: true,
      },
    ],
    promptOverride: `This is the Day 7 wrap-up call closing out the ED pilot follow-up.

Goals:
1. Verify identity (name/DOB).
2. Find out whether the follow-up appointment was booked and attended — and if not, what got in the way.
3. If they were discharged on antibiotics, check whether they finished or are still taking the course.
4. Do a final comprehension re-check on the required teach-back items.
5. Collect the SUS satisfaction survey if they are willing.
6. Escalate per the red-flag tiers if anything reported warrants it, then send a structured summary and close out the journey.`,
    sortOrder: startSortOrder + 2,
  },
];

/** The in-ED teach-back session shared by the two teach-back study arms. */
export const edTeachBackDay0Touchpoint = (sortOrder: number) => ({
  dayOffset: 0,
  // 2026-11-04: the in-ED session is run on the spot, so it fires immediately
  // (like the ED-transitions intro), not hours out. enrollment-contact-timing
  // still holds the first call to ~5 min after enrollment. Study-preset timing
  // change — pending Brock/Nadine sign-off (the pinned fixture was updated to
  // match this deliberate revision).
  minuteOffset: 3,
  timeOfDay: 'immediate' as const,
  channel: 'call' as const,
  callVariant: 'teach_back',
  purpose: 'ed_teachback_session',
  checklistItems: [
    { key: 'ed_identity_verified_day0', label: 'Patient identity verified (name/DOB)', required: true },
    {
      key: 'ed_diagnosis_explained',
      label: 'Diagnosis and its uncertainty explained (what the workup did and did not establish)',
      required: true,
    },
    { key: 'ed_expected_course_given', label: 'Expected course / anticipatory guidance given', required: true },
    { key: 'ed_home_care_meds_walked', label: 'Home care and medications walked through', required: true },
    // Sept 28, 2026: elicit and record, never book, in the ED (text only;
    // rows already enrolled keep their snapshot until a reseed is approved).
    { key: 'ed_followup_elicited', label: 'Follow-up plan elicited and recorded (no booking in the ED)', required: true },
    { key: 'ed_return_precautions_teachback', label: 'Return-precaution teach-back completed', required: true },
    { key: 'ed_understanding_confirmed', label: 'Understanding confirmed and teach-back results logged', required: true },
  ],
  promptOverride: `This is the in-ED teach-back session, happening while the patient is still in the emergency department before they go home.

Goals:
1. Verify identity (name/DOB).
2. Explain their diagnosis in plain language, including honest uncertainty about what the workup did and did not establish.
3. Give anticipatory guidance: what the next few days should feel like, what is normal and what is not.
4. Walk through home care and their discharge medications.
5. Elicit their follow-up plan and record it. Do not try to book or schedule anything during this session, and do not ask about their availability.
6. Complete the return-precaution teach-back — have them say the return precautions back in THEIR OWN WORDS, re-teach once if anything is missing, and log every result with log_teach_back_result.
7. Close with "What questions do you have for me?" — never "any questions?".`,
  sortOrder,
});

export function buildEdTeachBack7DayTouchpoints() {
  return [edTeachBackDay0Touchpoint(0), ...edPilotFollowUpTouchpoints(1)];
}

export function buildEdTeachBackOnlyTouchpoints() {
  return [edTeachBackDay0Touchpoint(0)];
}

export function buildEdFollowUp7DayTouchpoints() {
  return [
    // TP0: Day 0 evening — welcome SMS after they get home.
    {
      dayOffset: 0,
      minuteOffset: 0,
      timeOfDay: 'evening' as const,
      channel: 'sms' as const,
      purpose: 'ed_welcome_sms',
      checklistItems: [],
      messageTemplate:
        "Hi, this is your care team following up after your emergency department visit today. We'll check in with you over the next week to see how you're doing and answer any questions. Reply any time — and if anything gets worse, please call us right away.",
      sortOrder: 0,
    },
    ...edPilotFollowUpTouchpoints(1),
  ];
}

// The intro below is stored at +3 because this preset is pinned
// (scripts/__tests__/__fixtures__/ed-transitions-preset.json). At assignment,
// applyEnrollmentContactTiming (packages/scheduler) moves it to +5 and adds the
// heads-up text first, so the stored offset is never what rings.
export function buildEdTransitions7DayTouchpoints() {
  return [
    {
      dayOffset: 0,
      minuteOffset: 3,
      timeOfDay: 'immediate' as const,
      channel: 'call' as const,
      purpose: 'ed_intro_session',
      callVariant: 'ed_intro',
      // The in-ED intro's own checklist (contact prefs, purpose, coverage, and
      // the "I'll call this evening" expectation) — NOT the empty list, which
      // left the intro call with no coverage state to mark at all. Sourced from
      // the one definition in call-zero-touchpoint.ts so the checklist and the
      // ed_intro prompt/tool set can never drift apart. Preset 7 only; the WCM
      // study presets are untouched (the HEAD fixture pins that).
      checklistItems: [...ED_INTRO_CHECKLIST],
      sortOrder: 0,
    },
    {
      dayOffset: 0,
      minuteOffset: Number(process.env.ED_SAME_DAY_CALL_MINUTES) || 240,
      timeOfDay: 'same_day' as const,
      channel: 'call' as const,
      purpose: 'ed_same_day_call',
      checklistItems: [
        { key: 'ed_settled_at_home', label: 'Confirmed the patient is settled safely at home', required: true },
        { key: 'ed_meds_picked_up', label: 'Discharge medications were picked up or access barriers were routed', required: true },
        { key: 'ed_symptom_screen_same_day', label: 'Pain and symptoms checked against the expected course', required: true },
        { key: 'ed_followup_elicited_same_day', label: 'Follow-up requirement elicited and routed', required: true },
        { key: 'ed_return_precautions_same_day', label: 'Required return precautions confirmed with teach-back', required: true },
      ],
      promptOverride: `Confirm that the patient is settled safely at home and has picked up the medications they need. Compare pain and other symptoms with the expected course, elicit and route the follow-up requirement, and use teach-back only for required return-precaution items. Escalate or route access and booking barriers instead of inventing answers.`,
      sortOrder: 1,
    },
    {
      dayOffset: 1,
      minuteOffset: 0,
      timeOfDay: 'morning' as const,
      channel: 'sms' as const,
      purpose: 'ed_day1_checkin_sms',
      checklistItems: [],
      messageTemplate: ED_PILOT_DAY1_SMS,
      sortOrder: 2,
    },
    {
      dayOffset: 2,
      minuteOffset: 60,
      timeOfDay: 'morning' as const,
      channel: 'call' as const,
      purpose: 'ed_day2_call',
      checklistItems: [
        { key: 'ed_symptom_tiers_day2_p7', label: 'Symptoms screened against red-flag tiers and expected course', required: true },
        { key: 'ed_reteach_open_items_day2_p7', label: 'Only teach-back items not yet correct were re-taught', required: true },
        { key: 'ed_booking_status_day2_p7', label: 'Follow-up booking status and barriers checked', required: true },
        { key: 'ed_coverage_mismatch_day2_p7', label: 'Any coverage mismatch follow-up was routed', required: false },
      ],
      promptOverride: `Screen symptoms against both the diagnosis-specific red-flag tiers and expected course. Re-teach only items that are not yet correct, then check follow-up booking status and route any barrier. If a coverage mismatch remains open, confirm that it is handed to the right team without promising an outcome.`,
      sortOrder: 3,
    },
    {
      dayOffset: 4,
      minuteOffset: 0,
      timeOfDay: 'afternoon' as const,
      channel: 'sms' as const,
      purpose: 'ed_day4_checkin_sms',
      checklistItems: [],
      messageTemplate:
        "Hi, checking in — how are you doing? If your follow-up visit is scheduled, we have it on file; if not, reply and we'll help you get it booked.",
      sortOrder: 4,
    },
    {
      // This preset anchor may move to Day 6 only in a future cadence-engine wave.
      dayOffset: 5,
      minuteOffset: 0,
      timeOfDay: 'morning' as const,
      channel: 'call' as const,
      purpose: 'ed_antibiotic_completion_call',
      checklistItems: [
        { key: 'ed_antibiotic_course_status_p7', label: 'Antibiotic course completion status checked', required: true },
        { key: 'ed_antibiotic_missed_doses_p7', label: 'Missed doses or adherence barriers reviewed', required: true },
        { key: 'ed_antibiotic_tolerance_p7', label: 'Tolerance and concerning symptoms screened', required: true },
      ],
      promptOverride: `Check whether the antibiotic course is complete or still in progress and review missed doses or barriers without changing the prescribed plan. Screen for intolerance or concerning symptoms and route them through the appropriate escalation pathway.`,
      sortOrder: 5,
    },
    {
      dayOffset: 7,
      minuteOffset: 60,
      timeOfDay: 'morning' as const,
      channel: 'call' as const,
      purpose: 'ed_day7_wrap_call',
      checklistItems: [
        { key: 'ed_followup_attendance_day7_p7', label: 'Follow-up appointment attendance recorded', required: true },
        { key: 'ed_adherence_day7_p7', label: 'Medication adherence checked', required: true },
        { key: 'ed_final_comprehension_day7_p7', label: 'Final required comprehension re-check completed', required: true },
        { key: 'ed_sus_optional_day7_p7', label: 'Optional SUS survey offered', required: false },
        { key: 'ed_close_out_day7_p7', label: 'Journey close-out and care-team summary completed', required: true },
      ],
      promptOverride: `Confirm whether the follow-up appointment was attended and record the status with record_followup_appointment_status. Review adherence, complete a final re-check of required comprehension items, and optionally offer the SUS survey. Route anything still unresolved, send the final care-team summary, and close the journey.`,
      sortOrder: 6,
    },
  ];
}

/**
 * Preset 8 — ED Comprehension + Adaptive Follow-Up (FEATURE_ED_COMPREHENSION).
 *
 * A NEW preset, not an edit of preset 7. Preset 7 and the WCM study presets are
 * pinned byte-identical by `scripts/__tests__/preset-snapshot.test.ts`, and a
 * participant already enrolled keeps the policy they enrolled on. A site that
 * wants this cadence gets this preset; nobody is migrated silently.
 *
 * TWO DELIBERATE DIFFERENCES from preset 7, both from the 2026-09-21 discussion:
 *
 *  1. DAY 1 IS A CALL, NOT A TEXT. Preset 7's Day-1 touchpoint is
 *     `ed_day1_checkin_sms`, so the "next-day contact" was an SMS. The meeting
 *     asked for a guaranteed next-day CALL OPPORTUNITY, so Day 1 here is
 *     `ed_day1_call` and the SMS is gone. `ED_COMPREHENSION_ENVELOPE` declares
 *     `requiredChannel: 'call'` on that anchor so a text cannot satisfy it.
 *
 *  2. ASSESSMENT PRECEDES TEACHING, AND THE BASELINE IS RECORDED. Every
 *     teach-back prompt override here asks for the patient's own words BEFORE
 *     anything is explained, and says so explicitly. The baseline answer is
 *     recorded as its own attempt, which is what makes "what changed"
 *     measurable at all.
 *
 * Day 2 and Day 4 are deliberately NOT fixed touchpoints: after the guaranteed
 * Day-1 call, timing and channel come from the adaptive policy
 * (`ed-adaptive-policy.ts` + `decideNextTouchpoint`), which may schedule fewer
 * contacts when the patient is improving. The remaining rows are the anchors
 * that always exist.
 */
export function buildEdComprehensionTouchpoints() {
  return [
    {
      dayOffset: 0,
      minuteOffset: 3,
      timeOfDay: 'immediate' as const,
      channel: 'call' as const,
      purpose: 'ed_intro_session',
      callVariant: 'ed_intro',
      checklistItems: [...ED_INTRO_CHECKLIST],
      sortOrder: 0,
    },
    {
      dayOffset: 0,
      minuteOffset: Number(process.env.ED_SAME_DAY_CALL_MINUTES) || 240,
      timeOfDay: 'same_day' as const,
      channel: 'call' as const,
      purpose: 'ed_same_day_call',
      checklistItems: [
        { key: 'ed_settled_at_home', label: 'Confirmed the patient is settled safely at home', required: true },
        { key: 'ed_meds_picked_up', label: 'Discharge medications were picked up or access barriers were routed', required: true },
        { key: 'ed_symptom_screen_same_day', label: 'Pain and symptoms checked against the expected course', required: true },
        { key: 'ed_followup_elicited_same_day', label: 'Follow-up requirement elicited and routed', required: true },
        { key: 'ed_baseline_understanding_same_day', label: 'Baseline understanding elicited in the patient\'s own words BEFORE teaching', required: true },
      ],
      promptOverride: `Confirm that the patient is settled safely at home and has picked up the medications they need. Compare pain and other symptoms with the expected course, and elicit and route the follow-up requirement.

Before you explain anything about their discharge plan, ask them to tell you in their OWN WORDS what they understood: what happened in the emergency department, what they should watch for, and what happens next. Listen first and record what they say as their baseline, even when it is incomplete. Then teach only the parts that were missing, re-ask, and record that answer too. "Yes", silence, or agreement is never an answer — if you cannot hear their own words, record it as unscorable and try again later rather than assuming they understood. Escalate or route access and booking barriers instead of inventing answers.`,
      sortOrder: 1,
    },
    {
      // THE DELTA. A call, on the next local day. An SMS cannot satisfy this.
      dayOffset: 1,
      minuteOffset: 60,
      timeOfDay: 'morning' as const,
      channel: 'call' as const,
      purpose: 'ed_day1_call',
      checklistItems: [
        { key: 'ed_day1_call_offered', label: 'The guaranteed next-day call was offered', required: true },
        { key: 'ed_symptom_trajectory_day1', label: 'Symptom trajectory compared with the expected course', required: true },
        { key: 'ed_reinforce_open_items_day1', label: 'Only the comprehension gaps still open were re-taught and re-asked', required: true },
        { key: 'ed_followup_barrier_day1', label: 'Follow-up booking status and barriers checked', required: true },
      ],
      promptOverride: `This is the guaranteed next-day call. Ask how they are doing and compare their symptoms with the expected course; if they did not raise a symptom at all, that is unknown, not improvement.

Reinforce ONLY the comprehension items still open — do not re-run the whole script on someone who already showed you they understand. For each open item, ask for their own words again, and record what they actually say. If they decline the call or ask you to stop calling, record that as their choice and respect it.`,
      sortOrder: 2,
    },
    {
      dayOffset: 5,
      minuteOffset: 0,
      timeOfDay: 'morning' as const,
      channel: 'call' as const,
      purpose: 'ed_medication_completion_call',
      checklistItems: [
        { key: 'ed_med_course_status_p8', label: 'Medication course completion status checked', required: true },
        { key: 'ed_med_missed_doses_p8', label: 'Missed doses or adherence barriers reviewed', required: true },
        { key: 'ed_med_tolerance_p8', label: 'Tolerance and concerning symptoms screened', required: true },
      ],
      promptOverride: `Check whether the prescribed course is complete or still in progress, using the dates on their actual prescription rather than assuming a standard length. Review missed doses or barriers without changing the prescribed plan, screen for intolerance, and route concerns through the escalation pathway.`,
      sortOrder: 3,
    },
    {
      dayOffset: 7,
      minuteOffset: 60,
      timeOfDay: 'morning' as const,
      channel: 'call' as const,
      purpose: 'ed_day7_wrap_call',
      checklistItems: [
        { key: 'ed_followup_attendance_day7_p8', label: 'Follow-up appointment attendance recorded', required: true },
        { key: 'ed_adherence_day7_p8', label: 'Medication adherence checked', required: true },
        { key: 'ed_retention_check_day7_p8', label: 'Retention re-check of required comprehension items completed', required: true },
        { key: 'ed_close_out_day7_p8', label: 'Journey close-out and care-team summary completed', required: true },
      ],
      promptOverride: `Confirm whether the follow-up appointment was attended and record the status with record_followup_appointment_status. Review adherence, then re-check the required comprehension items one last time in their own words — this is a retention check, so ask even for items they got right earlier, briefly and without making them feel tested. Route anything still unresolved, send the final care-team summary, and close the journey.`,
      sortOrder: 4,
    },
  ];
}

/**
 * ED Wound Care (FEATURE_WOUND_CARE_PROTOCOL, 2026-09-27).
 *
 * One preset row: the first call after the patient leaves the ED, Day 1 at
 * 10:00 AM patient-local. The re-check and Day-7 calls are NOT preset rows —
 * the wound check runner adds them from the decision tree's outcome through
 * addTouchpointToProtocol (daily cap, calling-window clamp).
 */
export const edWoundCareEscalationRules = {
  max_attempts: 2,
  attempt_window_days: 1,
  on_exhausted: {
    action: 'create_escalation',
    reason:
      'Unable to reach the patient for a wound care call after their ED visit, after repeated attempts. Care team review required: this call checks the antibiotic, new redness, swelling or pain, and fever.',
  },
};

/** The first call after an ED visit for a leg or foot wound. Shared with the later 12-week course. */
export const woundCareFirstCallTouchpoint = (sortOrder: number) => ({
  dayOffset: 1,
  minuteOffset: 60, // 10:00am (9:00am morning base + 60)
  timeOfDay: 'morning' as const,
  channel: 'call' as const,
  callVariant: WOUND_CARE_VARIANT,
  purpose: 'ed_wound_first_call',
  checklistItems: [
    { key: 'wound_fc_identity_verified', label: 'Patient identity verified (name/DOB)', required: true },
    { key: 'wound_fc_meds', label: 'Q1: medicines taken, antibiotic started; any gap recorded, no advice given', required: true },
    { key: 'wound_fc_rsp', label: 'Q2: new or worse redness, swelling, pain asked against the discharge baseline', required: true },
    { key: 'wound_fc_fever', label: 'Q3: fever asked (only when Q2 was all no)', required: false },
    { key: 'wound_fc_outcome', label: 'Wound check recorded; outcome and next call told to the patient', required: true },
    { key: 'wound_fc_home_care', label: 'Leg raising and no pressure on the leg, dressing and supplies covered', required: true },
    { key: 'wound_fc_visit_and_ride', label: 'Wound doctor visit and the ride confirmed, or the gap recorded', required: true },
    { key: 'wound_fc_when_to_call', label: 'When to call the wound doctor vs 911 said back in their own words', required: true },
    { key: 'wound_fc_care_team_summary', label: 'Structured summary sent to the care team', required: true },
  ],
  promptOverride: `This is the first call after the patient's ED visit for a leg or foot wound.

Goals:
1. Verify identity (name/DOB).
2. Medicines first: taken, and the antibiotic started. No advice.
3. The wound check, in order: new or worse redness, swelling, pain against the discharge baseline; fever only if all three are no; pus if anything is positive. Record it with record_wound_check and say exactly what it returns.
4. Care at home: raising the leg and keeping pressure off it, the dressing, supplies, blood sugar.
5. The wound doctor visit and the ride.
6. Teach-back: when to call the wound doctor, and when to call 911.
7. Send a structured summary to the care team.`,
  sortOrder,
});

export function buildEdWoundCareTouchpoints() {
  return [woundCareFirstCallTouchpoint(0)];
}

// ============================================================================
// WCM ED STUDY PRESETS (named so the WCM setup command, scripts/wcm-setup.ts,
// creates exactly what this script seeds; Dec 10, 2026, WCM package K).
// ============================================================================
type PresetTemplateInput = Parameters<typeof protocolTemplateRepository.createWithTouchpoints>[0];
type PresetTouchpointsInput = Parameters<typeof protocolTemplateRepository.createWithTouchpoints>[1];

/** ED Discharge: 3-Day Follow-Up, the WCM default journey (default-journey.ts). */
export const ED_DISCHARGE_3DAY_TEMPLATE: PresetTemplateInput = {
  name: 'ED Discharge: 3-Day Follow-Up',
  description:
    'Default post-ED-discharge journey. Day 0 welcome + symptom check-in (SMS), Day 2 wellness check (call), Day 3 final follow-up + SUS survey (call). Auto-assigned at enrollment.',
  type: 'preset',
  presetKey: 'ed_discharge_3day',
  defaultLanguage: 'en',
  isActive: true,
  escalationRules: {
    max_attempts: 2,
    attempt_window_days: 1,
    on_exhausted: {
      action: 'create_escalation',
      reason:
        'Unable to reach patient during the 3-day ED discharge follow-up after repeated attempts. Care team review required.',
    },
  },
};

// The array below keeps its original indentation on purpose: the call
// instructions inside it are multi-line strings and must stay byte-identical.
export function buildEdDischarge3DayTouchpoints(): PresetTouchpointsInput {
  return (
    [
      // Block 12: OPTIONAL Call 0 arm for ED. ED enrollment already collects
      // contact prefs in-form, so the call-time script skips anything already
      // recorded (never double-asks); it still confirms the number and asks
      // them to save it. Off unless ED_INCLUDE_CALL_ZERO=true when seeding.
      ...(['1', 'true', 'yes', 'on'].includes((process.env.ED_INCLUDE_CALL_ZERO || '').trim().toLowerCase())
        ? [buildCallZeroTouchpoint({ sortOrder: -1, programName: 'the Weill Cornell emergency department follow-up program' })]
        : []),
      // TP0: Day 0 — welcome + symptom check-in (SMS)
      // minuteOffset is added on top of the timeOfDay base (morning = 9:00am).
      {
        dayOffset: 0,
        minuteOffset: 0, // 9:00am
        timeOfDay: 'morning',
        channel: 'sms',
        purpose: 'ed_discharge_welcome_sms',
        checklistItems: [],
        messageTemplate:
          "Hi, this is your care team following up after your recent ER visit. We're here to help you recover at home. How are you feeling today? Reply any time with questions or concerns — and please let us know right away if any symptoms get worse.",
        sortOrder: 0,
      },
      // TP1: Day 2 — wellness check + self-care reinforcement (call)
      {
        dayOffset: 2,
        minuteOffset: 60, // 10:00am (9:00am morning base + 60)
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'ed_discharge_wellness_call',
        checklistItems: [
          {
            key: 'ed_identity_verified',
            label: 'Patient identity verified (name/DOB)',
            required: true,
          },
          {
            key: 'ed_symptom_check_completed',
            label: 'Symptom check completed (new/worsening symptoms reviewed)',
            required: true,
          },
          {
            key: 'ed_medication_questions_addressed',
            label: 'Medication questions addressed (new/changed/stopped meds)',
            required: true,
          },
          {
            key: 'ed_self_care_reinforced',
            label: 'Self-care and discharge instructions reinforced',
            required: false,
          },
          {
            key: 'ed_care_team_summary_sent',
            label: 'Structured summary sent to care team',
            required: true,
          },
        ],
        promptOverride: `This is the Day 2 wellness check after the patient's recent ED discharge.

Goals:
1. Verify identity (name/DOB).
2. Ask how they're recovering and screen for new or worsening symptoms.
3. Address any questions about new, changed, or stopped medications from their discharge.
4. Reinforce self-care and discharge instructions.
5. If any red-flag/warning symptoms are reported, follow the escalation path.
6. Generate a structured summary for the care team.`,
        sortOrder: 1,
      },
      // TP2: Day 3 — final follow-up + SUS survey (call)
      {
        dayOffset: 3,
        minuteOffset: 60, // 10:00am (9:00am morning base + 60)
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'ed_discharge_final_call',
        checklistItems: [
          {
            key: 'ed_identity_verified_final',
            label: 'Patient identity verified (name/DOB)',
            required: true,
          },
          {
            key: 'ed_warning_signs_reviewed',
            label: 'Warning signs reviewed (when to return to the ED)',
            required: true,
          },
          {
            key: 'ed_followup_confirmed',
            label: 'Follow-up appointment(s) confirmed',
            required: true,
          },
          {
            key: 'ed_sus_survey_collected',
            label: 'SUS satisfaction survey collected',
            required: false,
          },
          {
            key: 'ed_care_team_summary_sent_final',
            label: 'Structured summary sent to care team',
            required: true,
          },
        ],
        promptOverride: `This is the Day 3 final follow-up call closing out the 3-day ED discharge journey.

Goals:
1. Verify identity (name/DOB).
2. Review warning signs and confirm the patient knows when to return to the ED.
3. Confirm any scheduled follow-up appointments.
4. Collect the SUS satisfaction survey if the patient is willing.
5. If any red-flag/warning symptoms are reported, follow the escalation path.
6. Generate a structured summary for the care team and close out the journey.`,
        sortOrder: 2,
      },
    ]
  );
}

export const ED_TEACHBACK_7DAY_TEMPLATE: PresetTemplateInput = {
  name: 'ED Teach-Back + 7-Day Follow-Up',
  description:
    'WCM ED pilot (teach-back arm). Day 0 in-ED teach-back session (call, RA-initiated), Day 1 check-in SMS, Day 2 symptom + re-teach call, Day 7 wrap-up + SUS survey.',
  type: 'preset',
  presetKey: 'ed_teachback_7day',
  defaultLanguage: 'en',
  isActive: true,
  escalationRules: edPilotEscalationRules,
};

export const ED_TEACHBACK_ONLY_TEMPLATE: PresetTemplateInput = {
  name: 'ED Teach-Back Only',
  description:
    'WCM ED pilot (teach-back-only arm). Day 0 in-ED teach-back session (call, RA-initiated). No follow-up texts or calls are scheduled afterwards.',
  type: 'preset',
  presetKey: 'ed_teachback_only',
  defaultLanguage: 'en',
  isActive: true,
  escalationRules: edPilotEscalationRules,
};

export const ED_FOLLOWUP_7DAY_TEMPLATE: PresetTemplateInput = {
  name: 'ED 7-Day Follow-Up',
  description:
    'WCM ED pilot (follow-up-only arm). Day 0 evening welcome SMS, Day 1 check-in SMS, Day 2 symptom call, Day 7 wrap-up + SUS survey. No in-ED teach-back session.',
  type: 'preset',
  presetKey: 'ed_followup_7day',
  defaultLanguage: 'en',
  isActive: true,
  escalationRules: edPilotEscalationRules,
};

/** The ED presets the WCM study uses, in seeding order. */
export function wcmEdStudyPresets(): Array<{ template: PresetTemplateInput; touchpoints: PresetTouchpointsInput }> {
  return [
    { template: ED_DISCHARGE_3DAY_TEMPLATE, touchpoints: buildEdDischarge3DayTouchpoints() },
    { template: ED_TEACHBACK_7DAY_TEMPLATE, touchpoints: buildEdTeachBack7DayTouchpoints() },
    { template: ED_TEACHBACK_ONLY_TEMPLATE, touchpoints: buildEdTeachBackOnlyTouchpoints() },
    { template: ED_FOLLOWUP_7DAY_TEMPLATE, touchpoints: buildEdFollowUp7DayTouchpoints() },
  ];
}

async function seedPresets() {
  logger.info('Starting protocol preset seeding...');

  // ============================================================================
  // CLEANUP: Deactivate deprecated presets before seeding
  // ============================================================================
  const deprecatedPresetKeys = [
    '2week', // Old 2-Week Follow-Up Visit Assurance
    '48h', // 48-Hour Post-Discharge
    '1month', // 1-Month Medication Optimization
    'labs_prelab', // CTP Labs: Pre-Lab Outreach
    'labs_results', // CTP Labs: Results Explanation
    'ctp_home_visit_confirm', // CTP Home Visit: Visit Confirmation + Pre-Visit Summary
    'ctp_home_visit_test_protocol', // Home Visit Test Protocol
    'ctp_symptom_followup', // Single-day HF Day-3 call — superseded by the tiered HF cascade
  ];

  // Deactivate every active row carrying a deprecated key (some keys were
  // seeded more than once historically, so findByPresetKey alone misses rows).
  const activeTemplatesForCleanup = await protocolTemplateRepository.findAllActive();
  for (const template of activeTemplatesForCleanup) {
    if (template.presetKey && deprecatedPresetKeys.includes(template.presetKey)) {
      logger.info(`Deactivating deprecated preset: ${template.presetKey}`, { id: template.id });
      await protocolTemplateRepository.deactivate(template.id);
    }
  }

  // Reseed guard: createWithTouchpoints always inserts a fresh row, so every
  // preset creation below first deactivates any still-active rows with the
  // same key (historically this script left duplicates behind on re-runs).
  const deactivateActivePresetRows = async (presetKey: string) => {
    const activeRows = await protocolTemplateRepository.findAllActive();
    for (const template of activeRows) {
      if (template.presetKey === presetKey) {
        logger.info(`Deactivating existing ${presetKey} preset before reseed`, { id: template.id });
        await protocolTemplateRepository.deactivate(template.id);
      }
    }
  };

  // ============================================================================
  // PROTOCOL 1: CTP HOME VISIT: Day-Before Confirmation (Confirm/Cancel/Reschedule)
  // Two call attempts (9am and 11am) with SMS heads-up before each
  // Hard deadline by 12pm to avoid last-minute scheduling issues
  // ============================================================================
  await deactivateActivePresetRows('ctp_visit_confirm_day_before');
  const presetVisitConfirmDayBefore = await protocolTemplateRepository.createWithTouchpoints(
    {
      name: 'CTP Home Visit: Day-Before Confirmation (Confirm/Cancel/Reschedule)',
      description:
        'Day-before home visit confirmation. Schedule: 9:15am SMS, 9:20am Call. If needed: 9:45am SMS, 9:50am Call. Hard deadline by 12pm. Supports confirm/cancel/reschedule.',
      type: 'preset',
      presetKey: 'ctp_visit_confirm_day_before',
      defaultLanguage: 'en',
      isActive: true,
      escalationRules: {
        max_attempts: 2,
        attempt_window_days: 1,
        on_exhausted: {
          action: 'create_escalation',
          reason:
            'Unable to confirm CTP home visit after 2 morning attempts. Nurse decision required: proceed vs cancel vs reschedule.',
        },
        // TODO: Anchoring metadata for runtime scheduler
        // anchorType: 'scheduled_visit',
        // anchorField: 'scheduled_visit_datetime',
        // anchorRelativeDay: 'day_before',
        // deadlineLocalTime: '12:00',
      },
    },
    [
      // TP0: SMS heads-up (9:45am)
      {
        dayOffset: 0,
        minuteOffset: 45, // 9:45am
        timeOfDay: 'morning',
        channel: 'sms',
        purpose: 'visit_confirm_sms_1',
        checklistItems: [],
        messageTemplate:
          "Hi, this is your care team. We'll call you in about 5 minutes to confirm tomorrow's home visit. Please confirm right away to avoid any scheduling issues. Feel free to reply here with any questions in the meantime.",
        sortOrder: 0,
      },
      // TP1: Call attempt #1 (9:50am)
      {
        dayOffset: 0,
        minuteOffset: 50, // 9:50am
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'visit_confirm_call_1',
        checklistItems: [
          // Required items
          {
            key: 'visit_identity_verified',
            label: 'Patient identity verified (name/DOB)',
            required: true,
          },
          {
            key: 'visit_datetime_confirmed',
            label: 'Visit date and time confirmed',
            required: true,
          },
          {
            key: 'visit_address_access_confirmed',
            label: 'Address and access details confirmed',
            required: true,
          },
          {
            key: 'visit_confirmation_status_recorded',
            label: 'Confirmation status recorded (confirmed/cancelled/rescheduled/no_contact)',
            required: true,
          },
          {
            key: 'care_team_summary_sent',
            label: 'Structured summary sent to care team',
            required: true,
          },
          // Optional items
          {
            key: 'caregiver_presence_checked',
            label: 'Caregiver/someone home presence checked',
            required: false,
          },
          {
            key: 'visit_prep_instructions_given',
            label: 'Preparation instructions given (meds/papers ready)',
            required: false,
          },
          {
            key: 'visit_expectations_set',
            label: 'Visit expectations and scope explained',
            required: false,
          },
          {
            key: 'new_info_captured',
            label: 'New info captured for care team (symptoms, falls, ED visits, etc.)',
            required: false,
          },
          {
            key: 'visit_reschedule_preferences_captured',
            label: 'Reschedule preferences captured (if rescheduling)',
            required: false,
          },
          {
            key: 'previsit_symptom_screen',
            label: 'Pre-visit symptom screen completed (light)',
            required: false,
          },
          {
            key: 'visit_safety_risk_assessed',
            label: 'Safety/environment risks assessed',
            required: false,
          },
          {
            key: 'scam_awareness_delivered',
            label: 'Scam awareness message delivered',
            required: false,
          },
          {
            key: 'education_teachback_delivered',
            label: 'Education delivered with teach-back (if appropriate)',
            required: false,
          },
        ],
        promptOverride: `This is the 9:50am confirmation call for tomorrow's home visit. HARD DEADLINE: Patient must confirm by 12pm today.

Goals:
1. Identity verification: Confirm name/DOB.
2. Confirm visit date, time, and who will be visiting.
3. Confirm address and access details (apartment number, building code, elevator, parking, pets).
4. CRITICAL BRANCHING:
   - If CONFIRMED: Proceed with preparation instructions and symptom screen.
   - If CANCELLED: Capture reason, thank them for letting us know, send care team summary.
   - If RESCHEDULE NEEDED: Capture preferred windows and constraints, let them know care team will follow up.
   - If NO ANSWER/VOICEMAIL: Leave message asking them to call back or confirm by 12pm.
5. Ask explicitly: "Is there anything new you want to share with the team before the visit? Any symptoms, falls, ED visits, or anything else?"
6. Light symptom screen if time: weight changes, shortness of breath, swelling.
7. At end: Generate structured summary + tasks for nurse/CM/CTP provider.
8. Remind: If not confirmed by 12pm, the nurse will call to make a decision.`,
        sortOrder: 1,
      },
      // TP2: SMS heads-up for retry (10:00am)
      {
        dayOffset: 0,
        minuteOffset: 60, // 10:00am
        timeOfDay: 'morning',
        channel: 'sms',
        purpose: 'visit_confirm_sms_2',
        checklistItems: [],
        messageTemplate:
          "Hi, we tried calling earlier about tomorrow's home visit. We'll try calling again in about 5 minutes. Please confirm right away. If we don't hear back, your nurse will call to make a decision.",
        sortOrder: 2,
      },
      // TP3: Call attempt #2 (10:05am)
      {
        dayOffset: 0,
        minuteOffset: 65, // 10:05am
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'visit_confirm_call_2',
        checklistItems: [
          // Required items (same core items)
          {
            key: 'visit_identity_verified',
            label: 'Patient identity verified (name/DOB)',
            required: true,
          },
          {
            key: 'visit_datetime_confirmed',
            label: 'Visit date and time confirmed',
            required: true,
          },
          {
            key: 'visit_address_access_confirmed',
            label: 'Address and access details confirmed',
            required: true,
          },
          {
            key: 'visit_confirmation_status_recorded',
            label: 'Confirmation status recorded (confirmed/cancelled/rescheduled/no_contact)',
            required: true,
          },
          {
            key: 'care_team_summary_sent',
            label: 'Structured summary sent to care team',
            required: true,
          },
          // Optional items (minimal subset for retry)
          { key: 'new_info_captured', label: 'New info captured for care team', required: false },
          {
            key: 'visit_reschedule_preferences_captured',
            label: 'Reschedule preferences captured',
            required: false,
          },
        ],
        promptOverride: `This is the SECOND (10:05am) confirmation call for tomorrow's home visit. This is the final automated attempt before nurse escalation.

Keep this call focused and efficient:
1. Verify identity (name/DOB).
2. Confirm visit or capture cancel/reschedule status.
3. Any new info for the care team?
4. Remind: This is the last call before the nurse takes over to decide.
5. Generate structured summary + tasks.

If no answer: Leave voicemail explaining nurse will call by 12pm to make a decision.`,
        sortOrder: 3,
      },
    ]
  );
  logger.info('Created CTP Visit Confirm Day-Before preset', {
    id: presetVisitConfirmDayBefore.template.id,
  });

  // Link retries (10am SMS/10:05am Call) to 9:50am call failure for Visit Confirmation
  const visitTPs = presetVisitConfirmDayBefore.touchpoints;
  const visit9amCall = visitTPs.find((tp) => tp.purpose === 'visit_confirm_call_1');
  const visit11amSMS = visitTPs.find((tp) => tp.purpose === 'visit_confirm_sms_2');
  const visit11amCall = visitTPs.find((tp) => tp.purpose === 'visit_confirm_call_2');

  if (visit9amCall && visit11amSMS && visit11amCall) {
    const failureOutcomes = ['no_answer', 'voicemail', 'busy', 'failed'];
    await protocolTemplateRepository.updateTouchpoint(visit11amSMS.id, {
      dependsOnTouchpointId: visit9amCall.id,
      runIfOutcomes: failureOutcomes,
    });
    await protocolTemplateRepository.updateTouchpoint(visit11amCall.id, {
      dependsOnTouchpointId: visit9amCall.id,
      runIfOutcomes: failureOutcomes,
    });
    logger.info('Linked retries to call failure for Visit Confirmation');
  }

  // ============================================================================
  // PROTOCOL 2: CTP LABS: Lab Order Notification (Immediate)
  // Activated when assigned: SMS immediate, Call 1 min later, Call 2 min later
  // ============================================================================
  await deactivateActivePresetRows('ctp_lab_order_immediate');
  const presetLabOrderImmediate = await protocolTemplateRepository.createWithTouchpoints(
    {
      name: 'CTP Labs: Lab Order Notification (Immediate)',
      description:
        'Lab-order outreach. Schedule: 9:45am SMS, 9:50am Call. If needed: 10:00am SMS, 10:05am Call.',
      type: 'preset',
      presetKey: 'ctp_lab_order_immediate',
      defaultLanguage: 'en',
      isActive: true,
      escalationRules: {
        max_attempts: 2,
        attempt_window_days: 1,
        on_exhausted: {
          action: 'create_escalation',
          reason:
            'Unable to confirm lab plan after immediate and 2-hour retry attempts. Nurse decision required.',
        },
      },
    },
    [
      // TP0: SMS notification (9:45am)
      {
        dayOffset: 0,
        minuteOffset: 45,
        timeOfDay: 'morning',
        channel: 'sms',
        purpose: 'lab_order_sms_immediate',
        checklistItems: [],
        messageTemplate:
          "Hi, your care team has ordered labs for you. We'll call you in about 5 minutes to help you schedule or choose where to go. Feel free to reply here with any questions in the meantime.",
        sortOrder: 0,
      },
      // TP1: Call attempt #1 (9:50am)
      {
        dayOffset: 0,
        minuteOffset: 50,
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'lab_order_call_immediate',
        checklistItems: [
          { key: 'lab_order_notified', label: 'Patient notified of lab order', required: true },
          {
            key: 'lab_due_date_confirmed',
            label: 'Lab due date confirmed (if known)',
            required: true,
          },
          {
            key: 'lab_location_confirmed',
            label: 'Lab location confirmed (home draw vs site)',
            required: true,
          },
          {
            key: 'care_team_summary_sent',
            label: 'Structured summary sent to care team',
            required: true,
          },
          {
            key: 'lab_vendor_contact_shared',
            label: 'Lab vendor contact information shared',
            required: false,
          },
          {
            key: 'lab_preference_captured',
            label: 'Patient lab preference captured (home draw vs site)',
            required: false,
          },
          {
            key: 'barrier_assessed',
            label: 'Barriers assessed (transportation, fasting)',
            required: false,
          },
          {
            key: 'scam_awareness_delivered',
            label: 'Scam awareness message delivered',
            required: false,
          },
        ],
        promptOverride: `This is an immediate lab order notification call.
Goals:
1. Verify identity (name/DOB).
2. Inform them about the lab order and WHY it was ordered.
3. Lab vendor options: Home draw vs. LabCorp/Quest. Let patient choose.
4. Assess barriers (transportation, fasting, schedule).
5. Generate structured summary for care team.`,
        sortOrder: 1,
      },
      // TP2: SMS heads-up for retry (10:00am)
      {
        dayOffset: 0,
        minuteOffset: 60,
        timeOfDay: 'morning',
        channel: 'sms',
        purpose: 'lab_order_sms_retry',
        checklistItems: [],
        messageTemplate:
          "Hi, we tried calling earlier about your lab order. We'll try calling again in about 5 minutes to help you schedule. If we don't hear back, your care team will follow up.",
        sortOrder: 2,
      },
      // TP3: Call attempt #2 (10:05am)
      {
        dayOffset: 0,
        minuteOffset: 65,
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'lab_order_call_retry',
        checklistItems: [
          { key: 'lab_order_notified', label: 'Patient notified of lab order', required: true },
          {
            key: 'lab_location_confirmed',
            label: 'Lab location confirmed (home draw vs site)',
            required: true,
          },
          {
            key: 'care_team_summary_sent',
            label: 'Structured summary sent to care team',
            required: true,
          },
        ],
        promptOverride: `This is the follow-up retry call for the lab order.
Keep this call focused:
1. Verify identity.
2. Confirm they know about the lab order.
3. Help them choose: home draw or lab site?
4. Generate structured summary.`,
        sortOrder: 3,
      },
    ]
  );
  logger.info('Created CTP Lab Order Immediate preset', {
    id: presetLabOrderImmediate.template.id,
  });

  // Link retries (SMS + Call) to initial call failure
  const labTPs = presetLabOrderImmediate.touchpoints;
  const labInitialCall = labTPs.find((tp) => tp.purpose === 'lab_order_call_immediate');
  const labRetrySMS = labTPs.find((tp) => tp.purpose === 'lab_order_sms_retry');
  const labRetryCall = labTPs.find((tp) => tp.purpose === 'lab_order_call_retry');

  if (labInitialCall && labRetrySMS && labRetryCall) {
    const failureOutcomes = ['no_answer', 'voicemail', 'busy', 'failed'];
    await protocolTemplateRepository.updateTouchpoint(labRetrySMS.id, {
      dependsOnTouchpointId: labInitialCall.id,
      runIfOutcomes: failureOutcomes,
    });
    await protocolTemplateRepository.updateTouchpoint(labRetryCall.id, {
      dependsOnTouchpointId: labInitialCall.id,
      runIfOutcomes: failureOutcomes,
    });
    logger.info('Linked retry SMS and call to initial call failure for Lab Orders');
  }

  // ============================================================================
  // HF POST-DISCHARGE CASCADE (doc 11 §3b) — three tiers, default = standard.
  // Call density mirrors the Dharmarajan readmission-hazard curve (densest
  // days 2–7, no hard taper days 8–15, coverage to day 30+); gdmt_check
  // variants follow the STRONG-HF week-1/2/3/6 titration-support skeleton.
  // Every call day = SMS heads-up + call + same-day retry call linked on
  // failure outcomes. callVariant marks the module injected into the call's
  // behavioral/coaching instructions at execution time; the base staged voice
  // agenda (symptoms → weight → meds → appointments → fluids/salt) is
  // unchanged. Replaces the single-day ctp_symptom_followup for new
  // enrollments (deactivated in the cleanup block above).
  // Cascade frequencies, tier criteria, and variant scripts are PENDING
  // Dr. Daniels sign-off (doc 11 §5) — seeded dark: nothing auto-assigns
  // these presets until the enrollment tier mapping is enabled.
  // ============================================================================
  const hfRedFlagDetection = {
    redFlagKeys: ['chest_pain', 'severe_breathing', 'syncope', 'confusion', 'blue_lips'],
    severityThreshold: 3,
    keywords: [
      'chest pain',
      'pressure',
      "can't breathe",
      'cant breathe',
      'short of breath at rest',
      'faint',
      'passed out',
      'unconscious',
      'confused',
      'blue lips',
      'blue fingertips',
    ],
  };

  type HfCallDaySpec = {
    day: number;
    variant?: string;
    timeOfDay?: 'morning' | 'evening';
  };

  const HF_BASE_CHECKLIST = [
    { key: 'identity_verified', label: 'Patient identity verified (name/DOB)', required: true },
    { key: 'red_flag_screen_completed', label: 'Red-flag symptom screen completed', required: true },
    { key: 'symptom_details_collected', label: 'Symptom details collected (onset/severity/trajectory)', required: true },
    { key: 'weight_captured_with_trend', label: "Today's weight captured and trend vs baseline reviewed", required: true },
    { key: 'med_adherence_per_class', label: 'Medication adherence checked per GDMT class', required: true },
    { key: 'care_team_summary_sent', label: 'Structured summary sent to care team', required: true },
  ];

  const HF_VARIANT_CHECKLIST: Record<string, Array<{ key: string; label: string; required: boolean }>> = {
    onboarding: [
      { key: 'weight_technique_coached', label: 'Weigh-in technique coached (morning, post-void, same scale)', required: true },
      { key: 'med_reconciliation_completed', label: 'Medication reconciliation vs discharge list completed', required: true },
      { key: 'followup_7day_visit_confirmed', label: '7-day clinician follow-up visit confirmed to exist', required: true },
      { key: 'caregiver_identified', label: 'Caregiver identified (if any)', required: false },
    ],
    fill_check: [
      { key: 'prescriptions_filled_confirmed', label: 'All discharge prescriptions picked up / barriers probed', required: true },
    ],
    teach_back: [
      { key: 'zone_teachback_completed', label: 'HF zone education with teach-back completed', required: true },
    ],
    appointment_support: [
      { key: 'clinician_visit_attendance_planned', label: '7-day clinician visit verified + attendance plan (transport/escort)', required: true },
    ],
    gdmt_check: [
      { key: 'titration_readiness_assessed', label: 'Per-class dose vs plan + tolerability screen (titration-readiness note to care team)', required: true },
    ],
    recheck: [
      { key: 'focused_recheck_completed', label: "Focused re-check of today's earlier signal completed", required: true },
    ],
    graduation: [
      { key: 'handoff_summary_generated', label: 'End-of-protocol handoff summary generated for care team', required: true },
    ],
  };

  const HF_SMS_TEMPLATE =
    "Hi — this is HEATHER, your AI care companion from the care team. We'll call you in about 5 minutes for your scheduled heart-health check-in. Reply here anytime if that's easier. If you have severe trouble breathing, chest pressure, fainting, or confusion, call 9-1-1 now.";

  // Day-0 onboarding fires 5 minutes after enrollment (see the immediate branch
  // below; ENROLLMENT_FIRST_CALL_DELAY_MINUTES), so its heads-up SMS names the
  // concrete call time. {callTime} is
  // resolved at send time from the paired onboarding call's scheduled instant,
  // in the patient's timezone (protocol-executor.ts).
  const HF_ONBOARDING_SMS_TEMPLATE =
    "Hi — this is HEATHER, your AI care companion from the care team. I'll call you in about 5 minutes, around {callTime}, for a quick welcome check-in. Reply here anytime if that's easier. If you have severe trouble breathing, chest pressure, fainting, or confusion, call 9-1-1 now.";

  const buildHfCascadeTouchpoints = (tierKey: string, days: HfCallDaySpec[]) => {
    const touchpoints: Array<Record<string, unknown>> = [];
    const retryPairs: Array<[string, string]> = [];
    let sortOrder = 0;
    for (const spec of days) {
      const timeOfDay = spec.timeOfDay ?? 'morning';
      const label = timeOfDay === 'evening' ? `d${spec.day}pm` : `d${spec.day}`;
      const smsPurpose = `hf_${tierKey}_${label}_sms`;
      const callPurpose = `hf_${tierKey}_${label}_call`;
      const retryPurpose = `hf_${tierKey}_${label}_retry`;
      // Day-0 onboarding is the FIRST program call and fires 5 minutes after
      // enrollment — `timeOfDay: 'immediate'` schedules at the enrollment
      // instant + minuteOffset in real UTC terms, bypassing the morning-window
      // math and the 9am–8pm clamp (protocol-graph.ts). The heads-up SMS goes
      // out at enrollment (+0) and names the concrete call time; the retry, if
      // the first call is missed, follows an hour later.
      const isImmediateOnboarding = spec.day === 0 && spec.variant === 'onboarding';
      // Morning: SMS 9:15, call 9:20, retry 11:20. Evening: SMS 18:00, call
      // 18:05, retry 19:05 (kept inside the 9am–8pm call window). Immediate
      // onboarding: SMS +0, call +5, retry +65 — all from the enrollment instant.
      const effectiveTimeOfDay: 'morning' | 'evening' | 'immediate' = isImmediateOnboarding
        ? 'immediate'
        : timeOfDay;
      const smsMinute = isImmediateOnboarding ? 0 : timeOfDay === 'evening' ? 0 : 15;
      const callMinute = isImmediateOnboarding ? ENROLLMENT_FIRST_CALL_DELAY_MINUTES : timeOfDay === 'evening' ? 5 : 20;
      const retryMinute = isImmediateOnboarding ? ENROLLMENT_FIRST_CALL_DELAY_MINUTES + 60 : timeOfDay === 'evening' ? 65 : 140;
      const smsTemplate = isImmediateOnboarding ? HF_ONBOARDING_SMS_TEMPLATE : HF_SMS_TEMPLATE;
      const variantNote = spec.variant ? ` Focus module for this call: ${spec.variant}.` : '';
      touchpoints.push(
        {
          dayOffset: spec.day,
          minuteOffset: smsMinute,
          timeOfDay: effectiveTimeOfDay,
          channel: 'sms',
          purpose: smsPurpose,
          checklistItems: [],
          messageTemplate: smsTemplate,
          sortOrder: sortOrder++,
        },
        {
          dayOffset: spec.day,
          minuteOffset: callMinute,
          timeOfDay: effectiveTimeOfDay,
          channel: 'call',
          purpose: callPurpose,
          callVariant: spec.variant ?? null,
          checklistItems: [
            ...HF_BASE_CHECKLIST,
            ...(spec.variant ? HF_VARIANT_CHECKLIST[spec.variant] ?? [] : []),
          ],
          promptOverride: `Scheduled HF post-discharge program call — day ${spec.day} of the ${tierKey}-tier cascade.${variantNote} Run the standard staged agenda (symptoms → weight + trend → meds per class → appointments → fluids/salt). If escalation triggers, continue the call and keep gathering details while supporting the patient.`,
          sortOrder: sortOrder++,
        },
        {
          dayOffset: spec.day,
          minuteOffset: retryMinute,
          timeOfDay: effectiveTimeOfDay,
          channel: 'call',
          purpose: retryPurpose,
          callVariant: spec.variant ?? null,
          checklistItems: [...HF_BASE_CHECKLIST],
          promptOverride: `SECOND attempt at today's HF program check-in (day ${spec.day}, ${tierKey} tier) — keep it efficient: identity, red-flag screen, focused symptom + weight + adherence check. If no answer, leave a HIPAA-safe voicemail and document for care team review.`,
          sortOrder: sortOrder++,
        },
      );
      retryPairs.push([callPurpose, retryPurpose]);
    }
    return { touchpoints, retryPairs };
  };

  // Tier schedules per doc 11 §3b. High-tier evening doubles on days 2–5 are
  // optional pending sign-off (§5 item 2) — they ship in the preset and can be
  // trimmed before the tier mapping goes live.
  const HF_TIER_SCHEDULES: Record<'standard' | 'high' | 'low', HfCallDaySpec[]> = {
    standard: [
      { day: 0, variant: 'onboarding' },
      { day: 2, variant: 'fill_check' },
      { day: 3, variant: 'teach_back' },
      { day: 4 },
      { day: 5, variant: 'appointment_support' },
      { day: 6 },
      { day: 7, variant: 'gdmt_check' },
      { day: 8 },
      { day: 10 },
      { day: 12 },
      { day: 14, variant: 'gdmt_check' },
      { day: 17 },
      { day: 21, variant: 'gdmt_check' },
      { day: 24 },
      { day: 28 },
      { day: 35 },
      { day: 42, variant: 'graduation' },
    ],
    high: [
      { day: 0, variant: 'onboarding' },
      { day: 2, variant: 'fill_check' },
      { day: 2, timeOfDay: 'evening', variant: 'recheck' },
      { day: 3, variant: 'teach_back' },
      { day: 3, timeOfDay: 'evening', variant: 'recheck' },
      { day: 4 },
      { day: 4, timeOfDay: 'evening', variant: 'recheck' },
      { day: 5, variant: 'appointment_support' },
      { day: 5, timeOfDay: 'evening', variant: 'recheck' },
      { day: 6 },
      { day: 7, variant: 'gdmt_check' },
      { day: 8 },
      { day: 9 },
      { day: 10 },
      { day: 11 },
      { day: 12 },
      { day: 13 },
      { day: 14, variant: 'gdmt_check' },
      { day: 15 },
      { day: 17 },
      { day: 19 },
      { day: 21, variant: 'gdmt_check' },
      { day: 23 },
      { day: 25 },
      { day: 27 },
      { day: 29 },
      { day: 35 },
      { day: 42, variant: 'graduation' },
    ],
    low: [
      { day: 0, variant: 'onboarding' },
      { day: 2, variant: 'fill_check' },
      { day: 3, variant: 'teach_back' },
      { day: 4 },
      { day: 5, variant: 'appointment_support' },
      { day: 6 },
      { day: 8, variant: 'gdmt_check' },
      { day: 10 },
      { day: 12 },
      { day: 14, variant: 'gdmt_check' },
      { day: 21, variant: 'gdmt_check' },
      { day: 28 },
      { day: 30, variant: 'graduation' },
    ],
  };

  const HF_TIER_META: Record<'standard' | 'high' | 'low', { name: string; graduationDay: number; description: string }> = {
    standard: {
      name: 'HF Post-Discharge Cascade: Standard Tier (Day 0–42)',
      graduationDay: 42,
      description:
        'Default HF post-discharge journey. Onboarding call within 24h, daily calls days 2–7 (fill check d2, teach-back d3, appointment support d5, GDMT check d7), every other day days 8–14 (GDMT d14), 2×/week days 15–30 (GDMT d21), weekly days 31–42, graduation + handoff day 42. SMS heads-up and same-day retry on every call day. Escalates on red-flag symptoms but continues the call.',
    },
    high: {
      name: 'HF Post-Discharge Cascade: High Tier (Day 0–42, intensified)',
      graduationDay: 42,
      description:
        'Intensified HF post-discharge journey for high-risk patients (red risk score, prior 30-day readmission, NYHA III–IV, lives alone, renal dysfunction — criteria pending clinical sign-off). Onboarding within 24h, 2×/day days 2–5 (AM full agenda + PM focused recheck), daily through day 14, every other day days 15–30, weekly to day 42 with graduation + handoff. GDMT checks days 7/14/21. SMS heads-up and same-day retry on every call day.',
    },
    low: {
      name: 'HF Post-Discharge Cascade: Low Tier (Day 0–30)',
      graduationDay: 30,
      description:
        'Lighter HF post-discharge journey for low-risk patients. Onboarding within 24h, daily calls days 2–5, every other day days 6–14 (GDMT d8/d14), weekly days 15–30 (GDMT d21), graduation + handoff day 30. SMS heads-up and same-day retry on every call day.',
    },
  };

  for (const tierKey of ['standard', 'high', 'low'] as const) {
    const presetKey = `hf_postdischarge_${tierKey}`;
    await deactivateActivePresetRows(presetKey);

    const meta = HF_TIER_META[tierKey];
    const { touchpoints: cascadeTouchpoints, retryPairs } = buildHfCascadeTouchpoints(
      tierKey,
      HF_TIER_SCHEDULES[tierKey]
    );
    // The HF cascade does NOT carry a separate Call 0 setup touchpoint: the
    // day-0 onboarding call is itself the first contact, firing at enrollment
    // + 5 minutes (immediate). A standalone Call 0 would collide with it at the
    // same +5 slot and double-dial. The onboarding variant already runs the
    // identity check and captures caregiver/preferences, and set_next_call_time
    // handles the "what time works for your next call" ask. (The ED arm can
    // still opt into Call 0 via ED_INCLUDE_CALL_ZERO — its onboarding call is
    // scheduled differently, so there is no collision there.)
    const touchpoints = [...cascadeTouchpoints];
    const createdHfPreset = await protocolTemplateRepository.createWithTouchpoints(
      {
        name: meta.name,
        description: meta.description,
        type: 'preset',
        presetKey,
        defaultLanguage: 'en',
        isActive: true,
        escalationRules: {
          max_attempts: 2,
          attempt_window_days: 1,
          on_exhausted: {
            action: 'create_escalation',
            reason:
              'Unable to complete a scheduled HF post-discharge cascade call after 2 attempts that day. Care manager review required.',
          },
          symptomDetection: hfRedFlagDetection,
          hfCascade: { tier: tierKey, graduationDay: meta.graduationDay },
        },
      },
      touchpoints as Parameters<typeof protocolTemplateRepository.createWithTouchpoints>[1],
    );

    const hfTouchpointsByPurpose = new Map(
      createdHfPreset.touchpoints.map((tp) => [tp.purpose, tp]),
    );
    const hfFailureOutcomes = ['no_answer', 'voicemail', 'busy', 'failed'];
    for (const [primaryPurpose, retryPurpose] of retryPairs) {
      const primary = hfTouchpointsByPurpose.get(primaryPurpose);
      const retry = hfTouchpointsByPurpose.get(retryPurpose);
      if (primary && retry) {
        await protocolTemplateRepository.updateTouchpoint(retry.id, {
          dependsOnTouchpointId: primary.id,
          runIfOutcomes: hfFailureOutcomes,
        });
      }
    }
    logger.info(`Created HF cascade preset ${presetKey}`, {
      id: createdHfPreset.template.id,
      touchpoints: createdHfPreset.touchpoints.length,
    });
  }


  // ============================================================================
  // PROTOCOL 5: TCM Post-Discharge Initial Outreach
  // Business-day anchored outreach with phone-only qualifying attempts for CMS TCM documentation.
  // ============================================================================
  await deactivateActivePresetRows('tcm_post_discharge_initial_outreach');
  const presetTcmInitialOutreach = await protocolTemplateRepository.createWithTouchpoints(
    {
      name: 'TCM Post-Discharge: Initial 2-Business-Day Outreach',
      description:
        'Dedicated transitional care management outreach protocol. Uses business-day scheduling from discharge, counts phone attempts only for TCM documentation, includes at least two qualifying attempts within the first 2 business days, and continues retries until successful or exhausted.',
      type: 'preset',
      presetKey: 'tcm_post_discharge_initial_outreach',
      defaultLanguage: 'en',
      isActive: true,
      escalationRules: {
        max_attempts: 4,
        attempt_window_days: 7,
        on_exhausted: {
          action: 'create_escalation',
          reason:
            'Unable to complete TCM post-discharge outreach after scheduled phone attempts. Care manager review required.',
        },
        tcm: {
          enabled: true,
          contactWindowBusinessDays: 2,
          qualifyingAttemptThreshold: 2,
          qualifyingChannels: ['call'],
          excludeFederalHolidays: true,
        },
      },
    },
    [
      {
        dayOffset: 1,
        minuteOffset: 0,
        timeOfDay: 'morning',
        channel: 'sms',
        purpose: 'tcm_sms_headsup_day1',
        checklistItems: [],
        messageTemplate:
          "Hi, this is your care team following up after your recent discharge. We'll call you shortly for your transitional care check-in. You can reply here if you need to reschedule.",
        sortOrder: 0,
      },
      {
        dayOffset: 1,
        minuteOffset: 5,
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'tcm_call_attempt_1',
        checklistItems: [
          {
            key: 'identity_verified',
            label: 'Patient identity verified if reached',
            required: true,
          },
          {
            key: 'med_reconciliation_completed',
            label: 'Medication reconciliation completed if reached',
            required: false,
          },
        ],
        promptOverride: `This is the first TCM post-discharge outreach call. If the patient answers, complete the transitional care check-in. If you reach voicemail, leave a brief HIPAA-safe callback message with your name, role, organization, and callback instructions only. If no contact is made, document the outcome clearly so the protocol can continue timely retries.`,
        sortOrder: 1,
      },
      {
        dayOffset: 1,
        minuteOffset: 360,
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'tcm_call_attempt_2',
        checklistItems: [
          {
            key: 'identity_verified',
            label: 'Patient identity verified if reached',
            required: true,
          },
          {
            key: 'med_reconciliation_completed',
            label: 'Medication reconciliation completed if reached',
            required: false,
          },
        ],
        promptOverride: `This is the second TCM post-discharge outreach call and should remain within the first business day after discharge. If voicemail answers, leave a HIPAA-safe callback request. If the patient does not answer, keep documentation concise and factual so the protocol can continue.`,
        sortOrder: 2,
      },
      {
        dayOffset: 2,
        minuteOffset: 5,
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'tcm_call_attempt_3',
        checklistItems: [
          {
            key: 'identity_verified',
            label: 'Patient identity verified if reached',
            required: true,
          },
          {
            key: 'med_reconciliation_completed',
            label: 'Medication reconciliation completed if reached',
            required: false,
          },
        ],
        promptOverride: `This is a continued TCM outreach call on the second business day after discharge. Attempt contact, leave a HIPAA-safe voicemail if needed, and document the outcome for TCM outreach tracking.`,
        sortOrder: 3,
      },
      {
        dayOffset: 3,
        minuteOffset: 5,
        timeOfDay: 'morning',
        channel: 'call',
        purpose: 'tcm_call_attempt_4',
        checklistItems: [
          {
            key: 'identity_verified',
            label: 'Patient identity verified if reached',
            required: true,
          },
          {
            key: 'med_reconciliation_completed',
            label: 'Medication reconciliation completed if reached',
            required: false,
          },
        ],
        promptOverride: `This is an additional TCM outreach retry outside the initial 2-business-day qualifying window. Continue trying to reach the patient, leave a HIPAA-safe voicemail if appropriate, and document the unsuccessful attempt clearly.`,
        sortOrder: 4,
      },
    ]
  );
  logger.info('Created TCM initial outreach preset', { id: presetTcmInitialOutreach.template.id });

  const tcmFailureOutcomes = ['no_answer', 'voicemail', 'busy', 'failed'];
  const tcmCall1 = presetTcmInitialOutreach.touchpoints.find(
    (tp) => tp.purpose === 'tcm_call_attempt_1'
  );
  const tcmCall2 = presetTcmInitialOutreach.touchpoints.find(
    (tp) => tp.purpose === 'tcm_call_attempt_2'
  );
  const tcmCall3 = presetTcmInitialOutreach.touchpoints.find(
    (tp) => tp.purpose === 'tcm_call_attempt_3'
  );
  const tcmCall4 = presetTcmInitialOutreach.touchpoints.find(
    (tp) => tp.purpose === 'tcm_call_attempt_4'
  );

  if (tcmCall1 && tcmCall2 && tcmCall3 && tcmCall4) {
    await protocolTemplateRepository.updateTouchpoint(tcmCall2.id, {
      dependsOnTouchpointId: tcmCall1.id,
      runIfOutcomes: tcmFailureOutcomes,
    });
    await protocolTemplateRepository.updateTouchpoint(tcmCall3.id, {
      dependsOnTouchpointId: tcmCall2.id,
      runIfOutcomes: tcmFailureOutcomes,
    });
    await protocolTemplateRepository.updateTouchpoint(tcmCall4.id, {
      dependsOnTouchpointId: tcmCall3.id,
      runIfOutcomes: tcmFailureOutcomes,
    });
    logger.info('Linked retries to call failure for TCM initial outreach');
  }

  // ============================================================================
  // PROTOCOL 5: ED DISCHARGE: 3-Day Follow-Up (default auto-enroll journey)
  // Mirrors IRB §11.3: Day 0 welcome + symptom check-in (SMS),
  // Day 2 wellness check + self-care reinforcement (call),
  // Day 3 final follow-up + SUS survey (call).
  // Assigned automatically at enrollment; day-offset based (no anchor).
  // ============================================================================
  await deactivateActivePresetRows('ed_discharge_3day');

  const presetEdDischarge3Day = await protocolTemplateRepository.createWithTouchpoints(
    ED_DISCHARGE_3DAY_TEMPLATE,
    buildEdDischarge3DayTouchpoints()
  );
  logger.info('Created ED Discharge 3-Day Follow-Up preset', {
    id: presetEdDischarge3Day.template.id,
  });

  // ============================================================================
  // PROTOCOL 6: ED TEACH-BACK + 7-DAY FOLLOW-UP (WCM ED pilot, arm 1)
  //
  // The teach-back arm. TP0 is the in-ED session the research assistant fires
  // from the enrollment success screen while the patient is still in the
  // department; the rest is the 7-day follow-up tail. Checklist items mirror
  // the AHRQ/SAEM/ACEP six elements plus identity, so the call's completion
  // criteria match the framework in the prompt layer.
  //
  // Scoped to the three study diagnoses; the per-diagnosis clinical content
  // (red-flag tiers, expected course, teach-back items) comes from the patient's
  // ed_diagnosis module at call time, NOT from these prompt overrides.
  // ============================================================================
  await deactivateActivePresetRows('ed_teachback_7day');

  const presetEdTeachBack7Day = await protocolTemplateRepository.createWithTouchpoints(
    ED_TEACHBACK_7DAY_TEMPLATE,
    buildEdTeachBack7DayTouchpoints()
  );
  logger.info('Created ED Teach-Back + 7-Day Follow-Up preset', {
    id: presetEdTeachBack7Day.template.id,
  });

  // ============================================================================
  // PROTOCOL 8: ED TEACH-BACK ONLY (WCM ED pilot, arm 3)
  //
  // The in-ED session on its own, with no follow-up tail: the RA runs the
  // teach-back before the patient leaves the department and nothing is
  // scheduled after it. This is the arm that isolates the teach-back itself —
  // comprehension at discharge without the confound of a week of check-ins —
  // and it is also the right choice for a patient who declines follow-up
  // contact but will still do the session in the room.
  //
  // Uses the SAME Day-0 touchpoint as Protocol 6 (edTeachBackDay0Touchpoint),
  // so the session is identical across arms and only the tail differs.
  // ============================================================================
  await deactivateActivePresetRows('ed_teachback_only');

  const presetEdTeachBackOnly = await protocolTemplateRepository.createWithTouchpoints(
    ED_TEACHBACK_ONLY_TEMPLATE,
    buildEdTeachBackOnlyTouchpoints()
  );
  logger.info('Created ED Teach-Back Only preset', {
    id: presetEdTeachBackOnly.template.id,
  });

  // ============================================================================
  // PROTOCOL 7: ED 7-DAY FOLLOW-UP (WCM ED pilot, arm 2 — the Lenox-Hill shape)
  //
  // Same 7-day tail as Protocol 6, minus the in-ED teach-back session, plus a
  // Day-0 evening welcome SMS. This is the follow-up-only comparison arm.
  // ============================================================================
  await deactivateActivePresetRows('ed_followup_7day');

  const presetEdFollowUp7Day = await protocolTemplateRepository.createWithTouchpoints(
    ED_FOLLOWUP_7DAY_TEMPLATE,
    buildEdFollowUp7DayTouchpoints()
  );
  logger.info('Created ED 7-Day Follow-Up preset', {
    id: presetEdFollowUp7Day.template.id,
  });

  // ============================================================================
  // ED TRANSITIONS: 7-DAY FOLLOW-UP (generic transitions lane)
  // ============================================================================
  await deactivateActivePresetRows('ed_transitions_7day');

  const presetEdTransitions7Day = await protocolTemplateRepository.createWithTouchpoints(
    {
      name: 'ED Transitions: 7-Day Follow-Up',
      description:
        'A generic seven-day ED transitions lane covering arrival home, symptom recovery, follow-up access, medication adherence, and close-out.',
      type: 'preset',
      presetKey: 'ed_transitions_7day',
      defaultLanguage: 'en',
      isActive: true,
      escalationRules: edPilotEscalationRules,
    },
    buildEdTransitions7DayTouchpoints()
  );
  logger.info('Created ED Transitions 7-Day preset', {
    id: presetEdTransitions7Day.template.id,
  });

  // ============================================================================
  // PRESET 8: ED COMPREHENSION + ADAPTIVE FOLLOW-UP (2026-09-21)
  // Seeded only when FEATURE_ED_COMPREHENSION is on, so a site that has not
  // adopted this revision never gains a selectable protocol it did not ask for.
  // ============================================================================
  if (['1', 'true', 'yes', 'on'].includes((process.env.FEATURE_ED_COMPREHENSION || '').trim().toLowerCase())) {
    await deactivateActivePresetRows('ed_comprehension_7day');

    const presetEdComprehension = await protocolTemplateRepository.createWithTouchpoints(
      {
        name: 'ED Comprehension + Adaptive Follow-Up',
        description:
          'Seven-day ED lane that elicits the patient\'s own understanding before teaching, carries unresolved gaps across the episode, guarantees a next-day call opportunity, and then adapts contact timing and channel to symptoms, comprehension, medications and follow-up needs.',
        type: 'preset',
        presetKey: 'ed_comprehension_7day',
        defaultLanguage: 'en',
        isActive: true,
        escalationRules: edPilotEscalationRules,
      },
      buildEdComprehensionTouchpoints()
    );
    logger.info('Created ED Comprehension + Adaptive Follow-Up preset', {
      id: presetEdComprehension.template.id,
    });
  }

  // ============================================================================
  // ED WOUND CARE (2026-09-27)
  // Seeded only when FEATURE_WOUND_CARE_PROTOCOL is on. The tree and pathway it
  // runs on are unsigned, so assignment is further limited to the sites in
  // config/wound-care-sites.json (demo only) by the assignment guard.
  // ============================================================================
  if (['1', 'true', 'yes', 'on'].includes((process.env.FEATURE_WOUND_CARE_PROTOCOL || '').trim().toLowerCase())) {
    await deactivateActivePresetRows('ed_wound_care');

    const presetEdWoundCare = await protocolTemplateRepository.createWithTouchpoints(
      {
        name: 'ED Wound Care',
        description:
          'For an ED patient going home with a leg or foot wound. A next-morning call on medicines, new or worse redness, swelling or pain, and fever. Positive findings go to the named wound doctor within 48 to 72 hours with a re-check call; all clear means a call in 7 days.',
        type: 'preset',
        presetKey: 'ed_wound_care',
        defaultLanguage: 'en',
        isActive: true,
        escalationRules: edWoundCareEscalationRules,
      },
      buildEdWoundCareTouchpoints()
    );
    logger.info('Created ED Wound Care preset', {
      id: presetEdWoundCare.template.id,
    });
  }

  logger.info('Protocol preset seeding completed successfully!', {
    presets: [
      {
        name: presetVisitConfirmDayBefore.template.name,
        id: presetVisitConfirmDayBefore.template.id,
        touchpoints: presetVisitConfirmDayBefore.touchpoints.length,
      },
      {
        name: presetLabOrderImmediate.template.name,
        id: presetLabOrderImmediate.template.id,
        touchpoints: presetLabOrderImmediate.touchpoints.length,
      },
      {
        name: presetTcmInitialOutreach.template.name,
        id: presetTcmInitialOutreach.template.id,
        touchpoints: presetTcmInitialOutreach.touchpoints.length,
      },
      {
        name: presetEdDischarge3Day.template.name,
        id: presetEdDischarge3Day.template.id,
        touchpoints: presetEdDischarge3Day.touchpoints.length,
      },
      {
        name: presetEdTeachBack7Day.template.name,
        id: presetEdTeachBack7Day.template.id,
        touchpoints: presetEdTeachBack7Day.touchpoints.length,
      },
      {
        name: presetEdFollowUp7Day.template.name,
        id: presetEdFollowUp7Day.template.id,
        touchpoints: presetEdFollowUp7Day.touchpoints.length,
      },
      {
        name: presetEdTeachBackOnly.template.name,
        id: presetEdTeachBackOnly.template.id,
        touchpoints: presetEdTeachBackOnly.touchpoints.length,
      },
      {
        name: presetEdTransitions7Day.template.name,
        id: presetEdTransitions7Day.template.id,
        touchpoints: presetEdTransitions7Day.touchpoints.length,
      },
    ],
  });
}

// Run if called directly
// Run only when this file itself is the entry point. The argv check matters:
// scripts/wcm-setup.ts imports this file and is bundled into one file, where
// `require.main === module` is true for every bundled module.
if (require.main === module && /seed-protocol-presets\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  seedPresets()
    .then(() => {
      console.log('✅ Protocol presets seeded successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('❌ Error seeding protocol presets:', error);
      process.exit(1);
    });
}

export { seedPresets };
