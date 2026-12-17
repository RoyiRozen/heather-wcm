/**
 * Patient summary: the text the patient reads. Fixed headings and lines from
 * copy.ts, the model's items, the dates and times filled in from the cited
 * follow-up, the contacts from contacts.ts. "- " bullets and straight quotes so
 * the text stays GSM-7 (153 characters a segment, not 67). No em dashes.
 *
 * When the conversation raised a red flag, "Watch out for" comes first.
 *
 * Pure.
 */
import { PATIENT_SUMMARY_COPY, openingLine } from './copy';
import { toGsm7 } from './text';
import type { ModelSummary, SummaryContact, SummaryFact, SummaryInputs } from './types';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const WHEN_WORDS_RE =
  /\b(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b|\btomorrow\b|\bnext week\b/i;

export interface RenderedSummary {
  text: string;
  sections: {
    talkedAbout: string[];
    toDo: string[];
    watchFor: string[];
    contacts: string[];
  };
  redFlagFirst: boolean;
}

/** "2026-11-10" → "Tue, Nov 10". A date that is not YYYY-MM-DD is returned as printed. */
export function formatFollowUpDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return date.trim();
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (Number.isNaN(at.getTime()) || at.getUTCMonth() !== mo - 1) return date.trim();
  return `${WEEKDAYS[at.getUTCDay()]}, ${MONTHS[mo - 1]} ${d}`;
}

/** " on Tue, Nov 10 at 2:30 PM" / " in 1 to 2 weeks" / "" from a follow-up fact. */
export function followUpWhen(fact: SummaryFact | undefined): string {
  const f = fact?.followUp;
  if (!f) return '';
  if (f.date) {
    const day = formatFollowUpDate(f.date);
    return f.time ? ` on ${day} at ${f.time.trim()}` : ` on ${day}`;
  }
  if (f.window) {
    const w = f.window.trim();
    return /^(in|within|by|on|at)\b/i.test(w) ? ` ${w}` : ` (${w})`;
  }
  return '';
}

/** One bullet: trimmed, one line, capitalized, ends with a period. */
export function cleanItem(text: string): string {
  let t = toGsm7(text).replace(/\s+/g, ' ').trim();
  t = t.replace(/^[-*•\s]+/, '');
  if (!t) return t;
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (!/[.!?]$/.test(t)) t += '.';
  return t;
}

function withWhen(itemText: string, refs: readonly string[], facts: ReadonlyMap<string, SummaryFact>): string {
  const base = cleanItem(itemText);
  // The model already said when (a number, a weekday or a month): leave it.
  if (/\d/.test(base) || WHEN_WORDS_RE.test(base)) return base;
  for (const ref of refs) {
    const when = followUpWhen(facts.get(ref));
    if (when) return `${base.replace(/[.!?]$/, '')}${when}.`;
  }
  return base;
}

export function contactLine(contact: SummaryContact): string {
  return contact.phone ? `${contact.label}: ${contact.phone}` : contact.label;
}

export function hasRedFlagFact(facts: readonly SummaryFact[]): boolean {
  return facts.some((f) => f.kind === 'escalation' || f.kind === 'check');
}

export function renderSummary(summary: ModelSummary, inputs: SummaryInputs): RenderedSummary {
  const copy = PATIENT_SUMMARY_COPY.en;
  const facts = new Map(inputs.facts.map((f) => [f.id, f]));

  const talkedAbout = summary.talkedAbout.map((i) => cleanItem(i.text)).filter(Boolean);
  const toDo = summary.toDo.map((i) => withWhen(i.text, i.refs, facts)).filter(Boolean);
  const watchFor = summary.watchFor.map((i) => cleanItem(i.text)).filter(Boolean);
  const contacts = inputs.contacts.map(contactLine);
  const redFlagFirst = hasRedFlagFact(inputs.facts);

  const bullets = (items: string[]) => items.map((i) => `- ${i}`).join('\n');
  const talkedBlock = `${copy.headings.talkedAbout}\n${bullets(talkedAbout)}`;
  const toDoBlock = `${copy.headings.toDo}\n${toDo.length ? bullets(toDo) : copy.nothingToDo}`;
  const watchBlock = `${copy.headings.watchFor}\n${watchFor.length ? `${bullets(watchFor)}\n` : `${copy.nothingToWatch}\n`}${copy.safetyLine[inputs.lane]}`;
  const contactBlock = `${copy.headings.contacts}\n${bullets(contacts)}\n${copy.stopLine}`;

  const blocks = redFlagFirst
    ? [openingLine(inputs.patientFirstName), watchBlock, talkedBlock, toDoBlock, contactBlock]
    : [openingLine(inputs.patientFirstName), talkedBlock, toDoBlock, watchBlock, contactBlock];

  return {
    text: toGsm7(blocks.join('\n\n')),
    sections: { talkedAbout, toDo, watchFor, contacts },
    redFlagFirst,
  };
}
