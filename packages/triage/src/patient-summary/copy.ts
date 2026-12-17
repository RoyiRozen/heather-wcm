/**
 * Patient summary: every fixed line the patient can read (headings, opening,
 * safety line, "nothing new", contact labels, STOP line).
 *
 * DRAFT WORDING, `reviewedBy: null`: pending Brock and Nadine (clinical
 * decision). Rules every line follows: no em dashes, GSM-7 characters only
 * (straight quotes, "- " bullets), first name only, nothing on the first line
 * that a lock screen should not show, and no promise that anyone will call.
 *
 * Pure. English only in v1 (Spanish is skipped: guardrails, readability and
 * this copy are English-only).
 */
import type { SummaryLane } from './types';

export const PATIENT_SUMMARY_COPY_VERSION = 'patient-summary-copy-v1';

export const PATIENT_SUMMARY_COPY = {
  version: PATIENT_SUMMARY_COPY_VERSION,
  /** Set to the clinician's name and the date once signed. */
  reviewedBy: null as string | null,
  en: {
    /** The only line a lock screen shows. First name only, or none. */
    openingNamed: (firstName: string) =>
      `Hi ${firstName}, this is Heather, your AI care companion. Here is a short summary of our call today.`,
    openingUnnamed: 'Hi, this is Heather, your AI care companion. Here is a short summary of our call today.',
    headings: {
      talkedAbout: 'What we talked about',
      toDo: 'What to do next',
      watchFor: 'Watch out for',
      contacts: 'Who to contact',
    },
    nothingToDo: "Nothing new to do from today's call.",
    nothingToWatch: 'Keep following your discharge papers.',
    /** Always the last line of "Watch out for". */
    safetyLine: {
      ed: 'Call 911 if you have chest pain, trouble breathing, or feel like you might pass out.',
      hf: 'Call 911 if you have chest pain, trouble breathing, or feel like you might pass out.',
    } satisfies Record<SummaryLane, string>,
    contacts: {
      heather: 'Text this number to reach Heather.',
      emergency: 'Emergency: 911',
      careTeam: 'Your care team',
      edOffice: 'ED follow-up office',
    },
    stopLine: 'Reply STOP to stop texts.',
  },
} as const;

/** The opening line for this patient. A name with anything but letters, spaces, ' or - is left out. */
export function openingLine(firstName: string | null | undefined): string {
  const name = cleanFirstName(firstName);
  return name ? PATIENT_SUMMARY_COPY.en.openingNamed(name) : PATIENT_SUMMARY_COPY.en.openingUnnamed;
}

export function cleanFirstName(firstName: string | null | undefined): string | null {
  const trimmed = (firstName ?? '').trim().split(/\s+/)[0] ?? '';
  if (!trimmed || trimmed.length > 30) return null;
  if (!/^[A-Za-z][A-Za-z'-]*$/.test(trimmed)) return null;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Every fixed line, exact text: the guardrail check exempts them
 * (`approvedLines`) and the review UI shows them as fixed.
 */
export function fixedLines(lane: SummaryLane): string[] {
  const c = PATIENT_SUMMARY_COPY.en;
  return [
    c.openingUnnamed,
    c.nothingToDo,
    c.nothingToWatch,
    c.safetyLine[lane],
    c.contacts.heather,
    c.contacts.emergency,
    c.stopLine,
  ];
}
