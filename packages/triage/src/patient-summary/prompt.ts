/**
 * Patient summary prompt. The model writes three sections as JSON, every item
 * citing the turns and fact ids it came from. It never writes a phone number
 * and never writes the contacts: code adds both. Pure.
 */
import { JARGON } from './glossary';
import type { CheckCode, SummaryInputs } from './types';
import { SUMMARY_LIMITS } from './types';

const PLAIN_SWAPS = ['edema', 'dyspnea', 'diuretic', 'hypertension', 'syncope', 'medication', 'physician', 'abdominal']
  .map((w) => `"${w}" -> "${JARGON[w]}"`)
  .join(', ');

export function summarySystemPrompt(): string {
  const L = SUMMARY_LIMITS;
  return [
    'You write a short text-message summary of a phone call between Heather (an AI care companion) and a patient.',
    'The patient reads it on a phone after the call. Write to the patient as "you". Heather is "I" or "we" only in "We talked about".',
    '',
    'ONLY USE WHAT IS IN FRONT OF YOU:',
    '- Every item must come from the numbered conversation turns or from the FACTS list. Never add advice, a dose, a date, a time, a place or a name that is not there.',
    '- If something was not discussed, leave it out. An empty section is fine. Never guess.',
    '- Do not change what the care team or the papers say. Never tell the patient to stop, start, skip, double, or change a medicine unless a med: fact says that exact action.',
    '- Every red flag in the FACTS list (esc: and chk: ids) MUST appear in "watchFor", citing that id, in plain words.',
    '- Do not write any phone number. Code adds the contacts.',
    '- Do not promise that anyone will call, reach out, follow up, or connect the patient. Do not write "your care team will".',
    '- Leave out mental health, alcohol or drug use, money, housing, insurance and sexual health, unless that is the to-do itself.',
    '- Do not start a sentence with "You have". Write "Your visit is ..." or "Go to your visit ..." instead.',
    '',
    'HOW TO WRITE:',
    '- 4th to 5th grade reading level. Short, common words. One idea per item.',
    `- Each item is one short sentence, at most ${L.sentenceMaxWords} words and ${L.itemMaxChars} characters.`,
    `- No medical words. Use plain words instead, for example ${PLAIN_SWAPS}.`,
    '- Warm and calm. No exclamation marks. No dashes. No emoji.',
    '',
    'SECTIONS:',
    `- talkedAbout: ${L.talkedAboutMin} to ${L.talkedAboutMax} items. What the patient told Heather and what was covered.`,
    `- toDo: 0 to ${L.toDoMax} items. Things the patient agreed to do or was told to do. kind is one of appointment, medicine, weight, watch, call_office, other. For a visit, cite its fu: id; code adds the date and time.`,
    `- watchFor: 0 to ${L.watchForMax} items. Warning signs that came up on the call or in the papers, and every red flag. Code adds the 911 line.`,
    '',
    'Return JSON only, in this shape:',
    '{"talkedAbout":[{"text":"...","turns":[1,2]}],"toDo":[{"text":"...","kind":"appointment","turns":[5],"refs":["fu:1"]}],"watchFor":[{"text":"...","turns":[7],"refs":["warn:1"]}]}',
    'turns are the turn numbers the item came from. refs are fact ids. Every item needs at least one turn or ref.',
  ].join('\n');
}

export function summaryUserPrompt(inputs: SummaryInputs): string {
  const turns = inputs.turns.map((t) => `${t.n}. ${t.role === 'patient' ? 'PATIENT' : 'HEATHER'}: ${t.text}`).join('\n');
  const facts = inputs.facts.length ? inputs.facts.map((f) => `- ${f.id}: ${f.text}`).join('\n') : '- (none)';
  return [`FACTS (from the patient's papers and this call):`, facts, '', 'CONVERSATION:', turns].join('\n');
}

const FEEDBACK: Partial<Record<CheckCode, string>> = {
  structure: 'Keep to the section sizes, one short sentence per item.',
  bad_citation: 'Cite only turn numbers and fact ids that exist, and give every item at least one.',
  ungrounded_item: 'Some items said things that are not in the turns or facts they cite. Use only what is there.',
  number_not_allowed: 'Some numbers are not in the cited turns or facts, or you wrote a phone number. Remove them.',
  negation_mismatch: 'One item turned a "not" or "no" around. Say it the way it was said.',
  red_flag_missing: 'Every esc: and chk: fact must have a watchFor item that cites it.',
  med_instruction_unverified: 'Do not tell the patient to stop, start, skip, double or change a medicine unless a med: fact says so.',
  promise_made: 'Do not promise that anyone will call or follow up.',
  sensitive_topic: 'Leave out sensitive topics unless they are the to-do itself.',
  reading_level: 'Use shorter words and shorter sentences.',
  jargon: 'Replace the medical words with plain words.',
  style: 'No dashes, emoji or exclamation marks.',
  guardrail: 'Do not start with "You have", do not say how many days or pounds, and do not give medicine advice.',
};

/** The one retry: the previous reply plus what to fix (fixed sentences, never patient words). */
export function retryUserMessage(codes: readonly CheckCode[], grade: number | null): string {
  const lines = codes.map((c) => FEEDBACK[c]).filter((l): l is string => !!l);
  if (grade !== null && grade > SUMMARY_LIMITS.gradeTarget && !codes.includes('reading_level')) {
    lines.push(FEEDBACK.reading_level!);
  }
  return ['Please fix these problems and return the full JSON again:', ...lines.map((l) => `- ${l}`)].join('\n');
}
