/**
 * Adaptive cadence for an ED encounter (plan 3.2, FEATURE_ED_EPISODE_TRACKING).
 * Pure: no DB, no clock — the caller passes `now` — so a whole 7-day episode
 * is simulated in a test.
 *
 * Process permission, rung 1 (Aug 14 decision): no human approves the cadence.
 * In THIS build the plan is advisory — it is computed and shown, not used to
 * schedule — until the team has tested it. The closure note it produces is
 * always human-reviewed.
 *
 * Rules:
 *  - Always a Day-1 call (the next day).
 *  - The patient's stated preferences (call vs text, best time) pick the
 *    channel after Day 1.
 *  - Condition triggers: an antibiotic course → an opt-in daily dose-time text
 *    and a completion check on its last day; cellulitis → is the redness past
 *    the marked border; laceration → suture/staple removal date + wound check;
 *    GI illness / dehydration → are fluids staying down.
 *  - Symptom trend on each contact: WORSE → assessment questions + tier, next
 *    contact tomorrow; SAME → keep cadence (every 2 days); BETTER → stretch to
 *    3 days ("Can I check in again in 3 days?"); RESOLVED → close.
 *  - Never more than one outbound contact per day unless the patient asked.
 *  - Close: RESOLVED, or the 7-day window is over — never with an open RED or
 *    YELLOW, or a safety-critical teach-back gap still at 1 or below.
 */
import type { EdKbConditionId } from '../ed-knowledge/types';

export type SymptomTrend = 'WORSE' | 'SAME' | 'BETTER' | 'RESOLVED';
export type Channel = 'call' | 'sms';

export interface EpisodeContact {
  day: number;
  channel: Channel;
  outbound: boolean;
  /** Did the patient actually talk/text back? */
  reached: boolean;
  trend?: SymptomTrend | null;
  /** Worst tier assessed on this contact. */
  tier?: 'RED' | 'YELLOW' | 'GREEN' | null;
}

export interface CadenceInput {
  /** Days since discharge (0 = the ED day). */
  today: number;
  conditions: EdKbConditionId[];
  dischargeMedications: string[];
  /** Free discharge text, for the suture removal window and antibiotic days. */
  dischargeText?: string;
  preferences?: { channel?: 'voice' | 'sms' | 'either' | null; bestTime?: string | null };
  contacts: EpisodeContact[];
  /** An escalation still open (not resolved by the care team). */
  openEscalationTier?: 'RED' | 'YELLOW' | null;
  /** Safety-critical teach-back topics still at 1 or below. */
  safetyGapsOpen?: number;
  /** The patient asked for more than one contact a day. */
  patientAskedForMore?: boolean;
  windowDays?: number;
}

export interface ConditionTrigger {
  kind: 'antibiotic_dose_text' | 'antibiotic_completion_check' | 'cellulitis_border_check' | 'suture_removal_reminder' | 'wound_check' | 'fluids_check';
  day?: number;
  /** What Heather asks or sends. */
  prompt: string;
  optIn?: boolean;
}

export interface CadencePlan {
  next: { day: number; channel: Channel; purpose: string; timeHint: string | null } | null;
  close: { reason: 'resolved' | 'window_complete'; tellPatient: string } | null;
  closeBlockedBy: string[];
  triggers: ConditionTrigger[];
  /** Why this plan — shown to reviewers. */
  basis: string[];
}

export const ED_WINDOW_DAYS = 7;

const ANTIBIOTIC_RE =
  /\b(cephalexin|keflex|nitrofurantoin|macrobid|cefpodoxime|augmentin|amoxicillin|azithromycin|zithromax|z-?pack|doxycycline|bactrim|trimethoprim|sulfamethoxazole|ciprofloxacin|cipro|levofloxacin|clindamycin|dicloxacillin|fosfomycin|linezolid|metronidazole|cefdinir|cefuroxime)\b/i;

/** Last day of the longest antibiotic course named ("… for 7 days"), else null. */
export function antibioticCourseEndDay(lines: string[], text = ''): number | null {
  const all = [...lines, ...text.split(/(?<=[.!?])\s+|\n/)];
  const days = all
    .filter((l) => ANTIBIOTIC_RE.test(l))
    .map((l) => /for\s+(\d{1,2})\s+days?/i.exec(l)?.[1])
    .filter((d): d is string => Boolean(d))
    .map(Number);
  if (days.length) return Math.max(...days);
  return all.some((l) => ANTIBIOTIC_RE.test(l)) ? null : null;
}

export function hasAntibiotic(lines: string[], text = ''): boolean {
  return [...lines, text].some((l) => ANTIBIOTIC_RE.test(l));
}

/** Suture/staple removal day from the discharge text ("removed in 7 days"). */
export function sutureRemovalDay(text = ''): number | null {
  const m = /(?:sutures?|stitches|staples?)[^.]{0,60}?(?:removed|removal|out)[^.]{0,30}?(?:in|within|after)\s+(\d{1,2})(?:\s*(?:-|–|to)\s*(\d{1,2}))?\s+days?/i.exec(text);
  if (!m) return null;
  return Number(m[2] ?? m[1]);
}

export function conditionTriggers(input: Pick<CadenceInput, 'conditions' | 'dischargeMedications' | 'dischargeText'>): ConditionTrigger[] {
  const out: ConditionTrigger[] = [];
  if (hasAntibiotic(input.dischargeMedications, input.dischargeText)) {
    out.push({
      kind: 'antibiotic_dose_text',
      optIn: true,
      prompt: 'Offer ONCE: "Would a short daily text at your dose time help you remember the antibiotic? What time works?" Only if they say yes.',
    });
    const end = antibioticCourseEndDay(input.dischargeMedications, input.dischargeText);
    out.push({
      kind: 'antibiotic_completion_check',
      day: end ?? undefined,
      prompt: 'On the last day of the course: "Have you been able to take every dose, and is today your last one?"',
    });
  }
  if (input.conditions.includes('cellulitis')) {
    out.push({ kind: 'cellulitis_border_check', prompt: 'Ask each contact: "Has the redness spread past the line you (or the team) drew?"' });
  }
  if (input.conditions.includes('laceration_repair')) {
    const day = sutureRemovalDay(input.dischargeText);
    out.push({ kind: 'suture_removal_reminder', day: day ?? undefined, prompt: 'Remind them of the date to have the stitches/staples removed (do not remove them yourself).' });
    out.push({ kind: 'wound_check', prompt: 'Wound check: more redness, drainage, or pain after the first 12 hours?' });
  }
  if (input.conditions.includes('gi_illness') || input.conditions.includes('dehydration')) {
    out.push({ kind: 'fluids_check', prompt: 'Ask each contact: "Are fluids staying down?"' });
  }
  return out;
}

const INTERVAL: Record<SymptomTrend, number> = { WORSE: 1, SAME: 2, BETTER: 3, RESOLVED: 0 };

export function planEdCadence(input: CadenceInput): CadencePlan {
  const window = input.windowDays ?? ED_WINDOW_DAYS;
  const basis: string[] = [];
  const triggers = conditionTriggers(input);
  const reached = input.contacts.filter((c) => c.reached).sort((a, b) => a.day - b.day);
  const last = reached[reached.length - 1];
  const trend: SymptomTrend = last?.trend ?? 'SAME';

  const closeBlockedBy: string[] = [];
  if (input.openEscalationTier) closeBlockedBy.push(`open ${input.openEscalationTier} escalation`);
  if ((input.safetyGapsOpen ?? 0) > 0) closeBlockedBy.push('safety-critical teach-back gap still ≤1');
  const completion = triggers.find((t) => t.kind === 'antibiotic_completion_check');
  if (completion?.day && input.today < completion.day && trend === 'RESOLVED') {
    closeBlockedBy.push(`antibiotic course runs to day ${completion.day} — completion check still due`);
  }

  // Close.
  const day1Done = reached.some((c) => c.day >= 1);
  if (day1Done && !closeBlockedBy.length && (trend === 'RESOLVED' || input.today >= window)) {
    const reason = trend === 'RESOLVED' ? 'resolved' : 'window_complete';
    basis.push(reason === 'resolved' ? 'Patient reported symptoms resolved.' : `The ${window}-day window is over.`);
    return {
      next: null,
      close: {
        reason,
        tellPatient: `We're going to stop the regular check-ins. You can text this number any time until day ${window} if anything changes — and call 9-1-1 for an emergency.`,
      },
      closeBlockedBy,
      triggers,
      basis,
    };
  }

  // Next contact.
  const outboundToday = input.contacts.filter((c) => c.outbound && c.day === input.today).length;
  let day: number;
  let purpose: string;
  if (!day1Done) {
    day = Math.max(1, input.today);
    purpose = 'Day-1 call (always)';
    basis.push('No Day-1 contact yet — the Day-1 call always happens.');
  } else {
    // RESOLVED but blocked from closing: keep a routine interval (or the
    // completion check, below) rather than contacting again the same day.
    day = Math.max((last?.day ?? input.today) + (trend === 'RESOLVED' ? INTERVAL.SAME : INTERVAL[trend]), input.today);
    purpose =
      trend === 'WORSE'
        ? 'Re-check a worsening symptom: assessment questions, then tier'
        : trend === 'BETTER'
          ? 'Stretched check-in ("Can I check in again in 3 days?")'
          : 'Routine check-in';
    basis.push(`Last trend ${trend} → next contact ${INTERVAL[trend]} day(s) after day ${last?.day}.`);
  }
  if (closeBlockedBy.length) basis.push(`Not closing: ${closeBlockedBy.join('; ')}.`);
  const completionDone = completion?.day !== undefined && input.contacts.some((c) => c.reached && c.day >= completion.day!);
  // Resolved early but the course is still running: the next touch is the completion check.
  if (completion?.day && !completionDone && trend === 'RESOLVED' && completion.day > day) day = completion.day;
  if (completion?.day && !completionDone && completion.day >= input.today && completion.day <= day) {
    day = completion.day;
    purpose = 'Antibiotic completion check (last day of the course)';
    basis.push(`Antibiotic course ends day ${completion.day}.`);
  }
  if (day <= input.today && outboundToday >= 1 && !input.patientAskedForMore) {
    day = input.today + 1;
    basis.push('Already contacted today — cap is one outbound contact per day.');
  }
  if (day > window) {
    return {
      next: null,
      close: closeBlockedBy.length
        ? null
        : { reason: 'window_complete', tellPatient: `You can text this number any time until day ${window} if anything changes — and call 9-1-1 for an emergency.` },
      closeBlockedBy,
      triggers,
      basis: [...basis, `Next contact would fall after day ${window}.`],
    };
  }

  const prefersText = input.preferences?.channel === 'sms';
  const channel: Channel = !day1Done || trend === 'WORSE' || !prefersText ? 'call' : 'sms';
  if (day1Done && prefersText && trend !== 'WORSE') basis.push('Patient prefers text.');
  return {
    next: { day, channel, purpose, timeHint: input.preferences?.bestTime ?? null },
    close: null,
    closeBlockedBy,
    triggers,
    basis,
  };
}
