/**
 * The ED teach-back card on the patient profile: its words, by arm (paper
 * facts PLAN 3.12.4 and 3.13). Pure, no DOM, so the copy is tested without
 * rendering the profile.
 *
 * One title, one body sentence that already says which number Heather calls,
 * the button (labels unchanged, chosen by the page), and a short list of what
 * to tell the patient before they leave. The copy follows the arm the patient
 * is on: the teach-back-only arm schedules nothing after the call, so its body
 * and list never promise a follow-up.
 *
 * Rule: no em dash or en dash in any string here (the test checks every output).
 */
import { formatUsPhone } from '../join-flow';

/** The three in-ED arms the card serves. */
export type TeachBackCardArm = 'teachback_7day' | 'teachback_only' | 'transitions';

/** Preset keys, the same ones PatientProfilePage reads. */
const TEACHBACK_ONLY_PRESET = 'ed_teachback_only';

/**
 * The arm for the card. The transitions arm is decided by the page (it also
 * needs the transitions flag); every other in-ED arm is teach-back, and only
 * `ed_teachback_only` schedules nothing after the call.
 */
export function teachBackCardArm(presetKey: string | null | undefined, isTransitionsArm: boolean): TeachBackCardArm {
  if (isTransitionsArm) return 'transitions';
  return presetKey === TEACHBACK_ONLY_PRESET ? 'teachback_only' : 'teachback_7day';
}

const FULL_US_PHONE = /^\(\d{3}\) \d{3}-\d{4}$/;

/**
 * The patient's phone as "(212) 555-0147" when it is a full US number (10
 * digits, or 11 with a leading 1), else the stored value trimmed. Null when
 * there is no phone. Never invents or pads a digit.
 */
export function teachBackPhone(raw: string | null | undefined): string | null {
  const stored = typeof raw === 'string' ? raw.trim() : '';
  if (!stored) return null;
  const digits = stored.replace(/\D/g, '');
  const usLength = digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
  if (usLength) {
    const formatted = formatUsPhone(stored);
    if (FULL_US_PHONE.test(formatted)) return formatted;
  }
  return stored;
}

export interface TeachBackCardCopy {
  /** Card heading. */
  title: string;
  /** The one body sentence, with the formatted phone (or "the patient"). */
  body: string;
  /** Shown once the call was placed. */
  startedLine: string;
  /** Heading of the short list for the person at the bedside. */
  listHeading: string;
  /** What to tell the patient before they leave. */
  listItems: string[];
}

export const TEACHBACK_CARD_STRINGS = {
  titleBeforeTeachBack: 'Call before they leave',
  titleBeforeTransitions: 'Ready for the intro call',
  titleStartedTeachBack: 'Teach-back session starting',
  titleStartedTransitions: 'Intro session starting',
  listHeading: 'Tell them before they leave',
  saveNumber: 'Save the number Heather calls from.',
  checksIn: 'Heather checks in over the next week.',
  tellsCareTeam: 'She tells the care team if something important comes up.',
  unknownPhone: 'the patient',
  unknownPhoneStarted: 'The patient should ring in a few seconds.',
} as const;

function bodyFor(arm: TeachBackCardArm, who: string): string {
  switch (arm) {
    case 'teachback_7day':
      return `Heather calls ${who} now, while they are still here. After that: a text on Day 1, a call on Day 2 and a wrap-up on Day 7.`;
    case 'teachback_only':
      return `Heather calls ${who} now, while they are still here. Nothing else is scheduled after this call.`;
    case 'transitions':
      return `Heather calls ${who} now to introduce herself.`;
  }
}

/**
 * Every string the card shows for this arm, phone and call state. `started` is
 * true once the session call was placed (the page's `teachBackState === 'started'`).
 */
export function teachBackCardCopy(input: {
  arm: TeachBackCardArm;
  phone: string | null | undefined;
  started: boolean;
}): TeachBackCardCopy {
  const s = TEACHBACK_CARD_STRINGS;
  const phone = teachBackPhone(input.phone);
  const transitions = input.arm === 'transitions';
  const title = input.started
    ? transitions
      ? s.titleStartedTransitions
      : s.titleStartedTeachBack
    : transitions
      ? s.titleBeforeTransitions
      : s.titleBeforeTeachBack;
  const listItems: string[] =
    input.arm === 'teachback_only'
      ? [s.saveNumber, s.tellsCareTeam]
      : [s.saveNumber, s.checksIn, s.tellsCareTeam];
  return {
    title,
    body: bodyFor(input.arm, phone ?? s.unknownPhone),
    startedLine: phone ? `${phone} should ring in a few seconds.` : s.unknownPhoneStarted,
    listHeading: s.listHeading,
    listItems,
  };
}
