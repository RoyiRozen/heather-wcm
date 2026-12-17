/**
 * WS-F prompt-line swaps for the at-home ED lane (ED pilot program
 * 2026-10-16, R3 P1-14), behind ED_SAFETY_OPS. Pure string transforms over the
 * shared blocks, so HF and wound care keep their text byte for byte.
 *
 * Who is paged now depends on the hours and the ED roster (6.6.1, 6.6.5):
 * outside the hours nobody is paged, and an empty ED roster pages nobody. So
 * Heather never says she is alerting anyone, and the after-hours note no
 * longer says the on-call clinician is paged.
 */
import { buildEmergency911Instruction } from '../emergency-tier-script';

/** The placeholder the IMMEDIATE 9-1-1 CRITERIA script is rendered with (escalation-zones.ts). */
const DESTINATION_PLACEHOLDER = '{the destination named in WHO GETS NOTIFIED, or "your care team"}';
/** The script's "I'm alerting ... right now." sentence, exactly as rendered there. */
export const ED_ALERTING_CLAUSE = `I'm alerting ${DESTINATION_PLACEHOLDER} right now. `;

const STEP_2_PREFIX = '2. Then escalate at level="emergency" so the care team is alerted';
export const ED_STEP_2_SAFETY_OPS =
  '2. Then escalate at level="emergency" so the alert is recorded for the care team. Do not say that you are alerting anyone or that anyone will call them.';

/** The at-home ED zone reference without the "I'm alerting" clause or its note. */
export function edZoneReferenceWithoutAlertingClaim(zone: string): string {
  const script = buildEmergency911Instruction('en', { destinationLabel: DESTINATION_PLACEHOLDER });
  const withoutClause = script.includes(ED_ALERTING_CLAUSE) ? zone.replace(ED_ALERTING_CLAUSE, '') : zone;
  return withoutClause
    .split('\n')
    .map((line) => (line.startsWith(STEP_2_PREFIX) ? ED_STEP_2_SAFETY_OPS : line))
    .join('\n');
}

/** The ED after-hours note's RED line: unchanged meaning for the patient, no paging claim. */
export const ED_AFTER_HOURS_RED_LINE_PAGED =
  '- For RED findings: unchanged. Direct the patient to 9-1-1 / ER now; the on-call clinician is still paged immediately.';
// Polish round 4 (with WS-B's one place for RED): the at-home RED action names
// one place, 911, as the at-home zone reference does. English only (the note
// has no Spanish form).
export const ED_AFTER_HOURS_RED_LINE_SAFETY_OPS =
  '- For RED findings: unchanged. Direct the patient to call 9-1-1 now, and not to drive. The alert waits on the dashboard; do not say anyone was alerted.';

/**
 * Polish round 5 (WS-B's verification N-01, applied to the after-hours note):
 * the WHERE TO GO form's YELLOW sentence no longer fixes the place as "back to
 * the emergency department"; the papers' own list holds signs WHERE TO GO sends
 * to 9-1-1. Only the WHERE TO GO form carries the sentence, so the note without
 * the block is untouched.
 */
export const ED_AFTER_HOURS_YELLOW_WHERE_TO_GO_PLACE =
  'Tell them what THEY do, from WHERE TO GO: where that sign sends them (a sign on their warning list means go back to the emergency department now), and call 9-1-1 for emergencies.';
export const ED_AFTER_HOURS_YELLOW_WHERE_TO_GO_PLACE_SAFETY_OPS =
  'Tell them what THEY do, from WHERE TO GO: the place it gives for that sign (call 9-1-1 now, and do not drive, for a sign it marks or lists for 9-1-1; otherwise its one action), and call 9-1-1 for emergencies.';

export function edAfterHoursNoteWithoutPagingClaim(note: string): string {
  return note
    .replace(ED_AFTER_HOURS_RED_LINE_PAGED, ED_AFTER_HOURS_RED_LINE_SAFETY_OPS)
    .replace(ED_AFTER_HOURS_YELLOW_WHERE_TO_GO_PLACE, ED_AFTER_HOURS_YELLOW_WHERE_TO_GO_PLACE_SAFETY_OPS);
}

/**
 * R3 P1-15: once Heather has sent an at-home patient to the emergency
 * department now, or to 9-1-1, the call has done its job: the safety
 * confirmation (6.3.1), then goodbye; never back to the agenda. Any other
 * urgent concern keeps today's rule (back to the next unfinished topic).
 */
export function edHomeStep8(nextTopicParenthetical: string): string {
  return `8. If the next step you gave is to go to the emergency department now, or to call 9-1-1, the call has done its job: ask once "Just so I know it landed, what will you do next?" (and repeat the step more firmly if they say they will stay home), then say a short, warm goodbye and call end_conversation. Do not go back to the agenda. Any other urgent concern does NOT end the check-in: the moment you have recorded it, go straight back to the NEXT unfinished required topic ${nextTopicParenthetical} and ask it as your very next question; do not drift to the summary or "any other questions."`;
}

/**
 * R3 final F-20 (behind ED_SAFETY_OPS, at-home ED calls): step 4's say-back is
 * skipped when step 8 applies, so the patient is asked to say it back once
 * (step 8's question), never twice.
 */
export const ED_HOME_STEP_4_SKIP_WHEN_STEP_8 =
  'Skip this say-back when step 8 applies (you told them to go to the emergency department now, or to call 9-1-1): step 8 asks its one question instead.';

/**
 * R3 final F-18 (behind ED_SAFETY_OPS): by text, step 5 agrees with step 8;
 * the place is the whole reply, so a follow-up question only for the one fact
 * still needed to know where to send them.
 */
export const ED_SMS_STEP_5 =
  '5. By text, ask a follow-up question only if you still need one fact to know where to send them (see step 8); otherwise ask nothing more.';

/**
 * Polish round 5 N-06 (behind ED_SAFETY_OPS): by text, a fixed safety line (a
 * warning-sign line or a 911 line) is the whole reply (standing rules), so
 * step 1 adds nothing after it.
 */
export const ED_SMS_STEP_1 =
  '1. By text, after a fixed safety line (a warning-sign line or a 911 line), add nothing: that line is the whole reply. Otherwise, say once that the concern is recorded for care-team review.';

/** R3 P2-16: texts never quiz. */
export const ED_SMS_STEP_4 =
  '4. By text, do not ask them to say it back or quiz them: the next step in plain words is enough.';

/** R3 P1-15 by text: the place is the whole reply. */
export const ED_SMS_STEP_8 =
  '8. By text, once you have told them where to go, that is the whole reply: no other topic, and a question only if you still need one fact to know where to send them.';

/** R3 P2-9: the HF weight line of the escalation tool policy (log_daily_weight is never on an ED call). */
export const HF_WEIGHT_POLICY_LINE =
  '- If that same statement contains a complete weight measurement, still call log_daily_weight silently, preferably alongside the emergency escalation. Logging the measurement must not delay emergency action and its urgent weight result must not create or speak a second, lower-severity escalation.\n';
export const HF_THRESHOLD_EXAMPLES = '(e.g., exact weight gain amounts, inhaler frequency counts)';
export const ED_THRESHOLD_EXAMPLES = '(e.g., the exact fever number, or how long a symptom has to last)';

export function edToolPolicyWithoutHfLines(policy: string): string {
  return policy.replace(HF_WEIGHT_POLICY_LINE, '').replace(HF_THRESHOLD_EXAMPLES, ED_THRESHOLD_EXAMPLES);
}

/**
 * R3 final F-11 (behind ED_SAFETY_OPS): the in-ED after-hours note. An in-ED
 * session can run after coverage hours (3.1). Anything happening RIGHT NOW in
 * the emergency department, at any tier, means "tell their nurse or doctor
 * now" (the in-ED IMMEDIATE rule: it cannot wait until after this call); only
 * a concern that is not happening now may wait until before they leave. The
 * alert waits for the morning (D8), not "next business day". The first two
 * lines are today's, word for word.
 */
export const ED_AFTER_HOURS_NOTE_IN_ED_SAFETY_OPS = `=== AFTER-HOURS NOTE (active now) ===
This conversation is happening OUTSIDE the care team's normal review hours, but the patient is still in the emergency department, where their nurse and doctor are right there.
- For anything happening RIGHT NOW (RED or YELLOW): tell them to tell their nurse or doctor now; it cannot wait until after this call.
- A concern that is not happening right now can wait: tell them to mention it to their nurse or doctor before they leave.
- The alert waits for the care team in the morning; do not say anyone was alerted, and do not promise that anyone will call them tonight.`;
