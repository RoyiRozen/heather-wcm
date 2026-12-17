/**
 * Which option to take in a phone menu, by rules. Pure. The model is asked
 * (`ask_model`) only when the rules find options but none they can place.
 *
 * Order: an extension on file when the menu invites one → the option for this
 * call's goal (appointments, the pharmacist, records…) → the operator / front
 * desk / "all other questions" → for speech menus, the goal word. Never a trap
 * (cancel, billing, refills, the nurse line, Spanish, leaving a message, the
 * emergency line). When stuck: press 0, then say "representative", then
 * "agent", then give up as menu_failed.
 */
import type { MenuOption } from './menu';

export type OfficeCallGoal = 'booking' | 'pharmacy' | 'transport' | 'referral_status' | 'dme' | 'home_health' | 'records';

// Stems, so no trailing word boundary: "appointment" must match "appointments", "schedul" "scheduling".
const GOAL_LABELS: Record<OfficeCallGoal, RegExp> = {
  booking: /\b(?:appointment|schedul|book|new\s+patient|existing\s+patient|referral|citas?)/i,
  pharmacy: /\b(?:pharmacist|pharmacy\s+(?:staff|team)|prescription\s+status|status\s+of\s+(?:a|your)\s+prescription|speak\s+(?:to|with)\s+(?:a\s+)?pharmacist)/i,
  transport: /\b(?:ride|trip|transport|reservation)/i,
  referral_status: /\b(?:referral|intake|new\s+patient|appointment|schedul)/i,
  dme: /\b(?:order|deliver|equipment|supplies|customer\s+service)/i,
  home_health: /\b(?:referral|intake|admission|start\s+of\s+care|new\s+patient)/i,
  records: /\b(?:medical\s+records|records|release\s+of\s+information|health\s+information)/i,
};

const OPERATOR =
  /\b(?:operator|front\s+desk|reception(?:ist)?|representative|staff\s+member|team\s+member|all\s+other|other\s+questions|anything\s+else|everything\s+else|general\s+(?:questions|information)|speak\s+(?:to|with)\s+(?:a\s+|an\s+)?(?:person|someone|representative|staff|agent|member)|todo\s+lo\s+dem[aá]s|otras\s+preguntas)\b/i;

/**
 * Options that DO something on their own (cancel, move or confirm a visit, pay,
 * order a refill, leave a message) or lead somewhere Heather must not go (the
 * nurse line, the emergency line, another language). Always traps, even when
 * the label also mentions the goal: "To cancel an appointment, press 4" is not
 * the way to book one.
 */
const ACTION_TRAPS =
  /\b(?:cancel\w*|reschedul\w*|confirm\w*|pay|payments?|refills?|prescription\s+number|nurse|triage|leave\s+a\s+(?:message|voicemail)|voicemail|emergenc\w*|espa[nñ]ol|spanish)\b/i;
/** Topics Heather has no business in, unless the same option also names the goal ("appointments or billing"). */
const TOPIC_TRAPS = /\b(?:billing|bill|after[\s-]?hours|results|labs?|fax|directions|location)\b/i;
const GOAL_TRAPS: Partial<Record<OfficeCallGoal, RegExp>> = {
  booking: /\b(?:refills?|pharmacy|prescriptions?)\b/i,
  pharmacy: /\b(?:refills?|transfer\s+a\s+prescription)\b/i,
};

const SPEECH_WORD: Record<OfficeCallGoal, string> = {
  booking: 'appointments',
  pharmacy: 'pharmacist',
  transport: 'schedule a ride',
  referral_status: 'referrals',
  dme: 'customer service',
  home_health: 'referrals',
  records: 'medical records',
};

export const STUCK_LADDER = [
  { action: 'press', keys: '0' },
  { action: 'say', word: 'representative' },
  { action: 'say', word: 'agent' },
] as const;

export interface MenuDecisionInput {
  goal: OfficeCallGoal;
  options: MenuOption[];
  menuText: string;
  /** The extension on file for this office, if any. */
  extension?: string | null;
  /** The menu invites an extension ("if you know your party's extension"). */
  extensionPrompt?: boolean;
  /** The menu asks for patient identifiers (date of birth, phone, member id). */
  asksPatientDetails?: boolean;
  /** Times this same menu has been heard on the call. */
  repeats: number;
  repeatsBeforeStuck: number;
  /** Rungs of the stuck ladder already used on this call. */
  stuckStep: number;
  /** Keys already pressed on THIS menu (a press that looped back is not repeated). */
  pressedOnThisMenu: string[];
  /** The model may be asked when the rules cannot place any option. */
  modelAvailable?: boolean;
}

export type MenuDecision =
  | { action: 'press'; keys: string; label: string; why: 'goal' | 'operator' | 'extension' | 'stuck' }
  | { action: 'say'; word: string; why: 'speech_menu' | 'stuck' }
  | { action: 'ask_model'; options: MenuOption[] }
  | { action: 'give_up'; reason: 'needs_patient_details' | 'no_way_through' };

export function isTrapOption(goal: OfficeCallGoal, label: string): boolean {
  if (ACTION_TRAPS.test(label)) return true;
  // "For appointments or billing, press 1" still reaches scheduling.
  if (TOPIC_TRAPS.test(label)) return !GOAL_LABELS[goal].test(label);
  return GOAL_TRAPS[goal]?.test(label) ?? false;
}

function stuck(step: number): MenuDecision {
  const rung = STUCK_LADDER[step];
  if (!rung) return { action: 'give_up', reason: 'no_way_through' };
  return rung.action === 'press'
    ? { action: 'press', keys: rung.keys, label: 'operator (stuck)', why: 'stuck' }
    : { action: 'say', word: rung.word, why: 'stuck' };
}

export function chooseMenuAction(input: MenuDecisionInput): MenuDecision {
  const pressed = new Set(input.pressedOnThisMenu);
  const usable = input.options.filter((o) => !isTrapOption(input.goal, o.label) && !(o.via === 'press' && pressed.has(o.key)));
  const presses = usable.filter((o) => o.via === 'press');
  const says = usable.filter((o) => o.via === 'say');

  if (input.extensionPrompt && input.extension && !pressed.has(input.extension)) {
    return { action: 'press', keys: input.extension, label: 'extension on file', why: 'extension' };
  }

  if (input.repeats >= input.repeatsBeforeStuck) return stuck(input.stuckStep);

  const goalPress = presses.find((o) => GOAL_LABELS[input.goal].test(o.label));
  if (goalPress) return { action: 'press', keys: goalPress.key, label: goalPress.label, why: 'goal' };
  const operatorPress = presses.find((o) => OPERATOR.test(o.label));
  if (operatorPress) return { action: 'press', keys: operatorPress.key, label: operatorPress.label, why: 'operator' };

  if (input.asksPatientDetails) {
    // Never key in a date of birth or phone; with no way around it, a person decides.
    return input.stuckStep < STUCK_LADDER.length && presses.length === 0 && input.options.length === 0
      ? stuck(input.stuckStep)
      : { action: 'give_up', reason: 'needs_patient_details' };
  }

  const goalSay = says.find((o) => GOAL_LABELS[input.goal].test(o.label));
  if (goalSay) return { action: 'say', word: goalSay.key, why: 'speech_menu' };
  const operatorSay = says.find((o) => OPERATOR.test(o.label));
  if (operatorSay) return { action: 'say', word: operatorSay.key, why: 'speech_menu' };
  if (presses.length === 0 && (says.length > 0 || /\b(?:tell\s+me|say)\b/i.test(input.menuText))) {
    return { action: 'say', word: SPEECH_WORD[input.goal], why: 'speech_menu' };
  }

  if (presses.length > 0 && input.modelAvailable) return { action: 'ask_model', options: presses };
  return stuck(input.stuckStep);
}
