/**
 * Patient summary safety check. Deterministic, pure, runs before anyone sees
 * the draft. Every finding is a fixed code (types.ts CHECK_CODES) with an
 * optional fixed detail (a fact id, a count): never patient words.
 *
 * In review mode the codes are what the reviewer sees; in auto mode any code
 * sends the summary to review instead of the patient.
 *
 * What it checks, per item the model wrote:
 *   structure          section sizes, item length, total length
 *   bad_citation       every cited turn and fact id exists; every item cites something
 *   ungrounded_item    the item's content words are in what it cites; medicine
 *                      and proper names it uses are in what it cites
 *   number_not_allowed no phone numbers; every other number is in what it cites
 *   negation_mismatch  a "what we talked about" item that turns the patient's
 *                      "not" around (clause by clause)
 *   red_flag_missing   every escalation / symptom-check fact has a watchFor item citing it
 *   red_flag_present   the conversation raised a red flag (always review)
 *   med_instruction_unverified  stop/start/skip/double/change a medicine needs a
 *                      med: fact with that action
 *   promise_made       "will call you", "connect you", "your care team will"
 *   sensitive_topic    mental health, substances, money, housing, sexual health
 *   jargon / reading_level / style
 * and, on the rendered text: guardrail (the SMS reply guardrails, fixed lines
 * exempt), lock_screen (the first line), structure (total length), style (GSM-7).
 */
import { enforcePatientResponseGuardrails } from '../../../models/src/patient-response-guardrails';
import { PATIENT_SUMMARY_COPY, fixedLines } from './copy';
import { JARGON_FLAGGED, SENSITIVE_TERMS } from './glossary';
import { readingLevel } from './readability';
import { contactLine, type RenderedSummary } from './render';
import {
  containsPhrase,
  contentStems,
  digitRuns,
  escapeRegExp,
  hasNegation,
  nonGsm7Count,
  phoneShapedRuns,
  stem,
  words,
} from './text';
import {
  CHECK_CODES,
  SUMMARY_LIMITS,
  type CheckCode,
  type CheckFinding,
  type ModelSummary,
  type SummaryFact,
  type SummaryInputs,
  type VerifyResult,
} from './types';

type Section = 'talkedAbout' | 'toDo' | 'watchFor';

interface Item {
  section: Section;
  index: number;
  text: string;
  turns: number[];
  refs: string[];
}

const MIN_OVERLAP = 0.5;

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  ten: '10', eleven: '11', twelve: '12', fifteen: '15', twenty: '20', thirty: '30', forty: '40', fifty: '50',
  once: '1', twice: '2', hundred: '100',
};

/** Capitalized words that are not names. */
const NOT_NAMES = new Set(
  (
    'i heather ed er pm am dr mr mrs ms md np rn tylenol 911 monday tuesday wednesday thursday friday saturday sunday ' +
    'mon tue tues wed thu thurs fri sat sun january february march april may june july august september october november ' +
    'december jan feb mar apr jun jul aug sep sept oct nov dec ai ok'
  ).split(/\s+/)
);

const ABBREVIATIONS = new Set(['dr.', 'mr.', 'mrs.', 'ms.', 'st.', 'jr.', 'sr.', 'no.', 'vs.']);

const MED_CONTEXT_RE =
  /\b(medicines?|meds?|pills?|doses?|tablets?|capsules?|antibiotics?|inhalers?|insulin|water pills?|prescriptions?|refills?|patch(?:es)?|drops)\b/i;

const MED_VERBS: Record<string, 'stop' | 'start' | 'change' | 'never'> = {
  stop: 'stop',
  quit: 'stop',
  start: 'start',
  begin: 'start',
  restart: 'start',
  skip: 'never',
  doubl: 'never',
  increas: 'change',
  decreas: 'change',
  lower: 'change',
  rais: 'change',
  chang: 'change',
  switch: 'change',
  cut: 'change',
};

const PROMISE_PATTERNS: RegExp[] = [
  /\b(?:will|'ll|is going to|are going to|am going to)\s+(?:give you a\s+)?(?:call|reach out|contact|follow up|get back|check (?:in|on)|text)\b/i,
  /\bconnect(?:ing)? you\b/i,
  /\b(?:someone|a nurse|a doctor|your doctor|your nurse|your care team|the care team|the team|they)\s+(?:will|'ll)\b/i,
  /\bcall you back\b/i,
];

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function allItems(summary: ModelSummary): Item[] {
  return [
    ...summary.talkedAbout.map((i, index) => ({ section: 'talkedAbout' as const, index, text: i.text, turns: i.turns, refs: [] as string[] })),
    ...summary.toDo.map((i, index) => ({ section: 'toDo' as const, index, text: i.text, turns: i.turns, refs: i.refs })),
    ...summary.watchFor.map((i, index) => ({ section: 'watchFor' as const, index, text: i.text, turns: i.turns, refs: i.refs })),
  ];
}

/** What a fact says, for grounding: its text plus every structured field. */
export function factSourceText(fact: SummaryFact): string {
  const parts = [fact.text];
  if (fact.medicine) {
    const m = fact.medicine;
    parts.push(m.name, ...m.commonNames, m.strength ?? '', m.instructions ?? '');
  }
  if (fact.followUp) {
    const f = fact.followUp;
    parts.push(f.label, f.date ?? '', f.time ?? '', f.window ?? '');
  }
  if (fact.redFlag) parts.push(fact.redFlag.topic.replace(/[_-]+/g, ' '));
  return parts.filter(Boolean).join('. ');
}

function numbersIn(text: string): Set<string> {
  const out = new Set<string>(digitRuns(text));
  for (const w of words(text)) {
    const d = NUMBER_WORDS[w];
    if (d) out.add(d);
  }
  return out;
}

/** Clauses: sentences split again at commas, semicolons, "but", "and", "so". */
function clauses(text: string): string[] {
  return text
    .split(/[.!?;\n]+|,|\bbut\b|\band\b|\bso\b|\bthough\b/i)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

/** Capitalized words that do not start a sentence: treated as names. */
function properNames(text: string): string[] {
  const out: string[] = [];
  let sentenceStart = true;
  for (const raw of text.split(/\s+/)) {
    const t = raw.trim();
    if (!t) continue;
    const word = (t.match(/[A-Za-z][A-Za-z'-]*/) ?? [''])[0].replace(/'s$/, '');
    if (word && !sentenceStart && /^[A-Z]/.test(word) && !NOT_NAMES.has(word.toLowerCase())) out.push(word);
    // "Dr." and friends end with a period but do not end the sentence.
    sentenceStart = /[.!?]$/.test(t) && !ABBREVIATIONS.has(t.toLowerCase().replace(/[^a-z.]/g, ''));
  }
  return out;
}

function finding(code: CheckCode, item?: Item, detail?: string): CheckFinding {
  return item ? { code, section: item.section, item: item.index, ...(detail ? { detail } : {}) } : { code, section: 'text', ...(detail ? { detail } : {}) };
}

function medicineMentioned(text: string, names: readonly string[]): string[] {
  return names.filter((n) => n.trim().length >= 3 && containsPhrase(text, n));
}

export function verifySummary(summary: ModelSummary, inputs: SummaryInputs, rendered: RenderedSummary): VerifyResult {
  const L = SUMMARY_LIMITS;
  const findings: CheckFinding[] = [];
  const turnByN = new Map(inputs.turns.map((t) => [t.n, t]));
  const factById = new Map(inputs.facts.map((f) => [f.id, f]));
  const items = allItems(summary);

  // ── structure: section sizes ──
  if (summary.talkedAbout.length < L.talkedAboutMin || summary.talkedAbout.length > L.talkedAboutMax) {
    findings.push({ code: 'structure', section: 'talkedAbout', detail: `count:${summary.talkedAbout.length}` });
  }
  if (summary.toDo.length > L.toDoMax) findings.push({ code: 'structure', section: 'toDo', detail: `count:${summary.toDo.length}` });
  if (summary.watchFor.length > L.watchForMax) findings.push({ code: 'structure', section: 'watchFor', detail: `count:${summary.watchFor.length}` });

  for (const item of items) {
    if (item.text.length > L.itemMaxChars || /\n/.test(item.text)) findings.push(finding('structure', item, `chars:${item.text.length}`));

    // ── citations ──
    const validTurns = item.turns.filter((n) => turnByN.has(n));
    const validRefs = item.refs.filter((r) => factById.has(r));
    for (const n of item.turns) if (!turnByN.has(n)) findings.push(finding('bad_citation', item, `turn:${n}`));
    for (const r of item.refs) if (!factById.has(r)) findings.push(finding('bad_citation', item, `ref:${r.slice(0, 48)}`));
    if (validTurns.length + validRefs.length === 0) findings.push(finding('bad_citation', item, 'none'));

    const citedTurns = validTurns.map((n) => turnByN.get(n)!);
    const citedFacts = validRefs.map((r) => factById.get(r)!);
    const source = [...citedTurns.map((t) => t.text), ...citedFacts.map(factSourceText)].join('\n');

    // ── grounding ──
    const itemStems = contentStems(item.text);
    if (itemStems.size > 0 && source) {
      const sourceStems = contentStems(source);
      let hit = 0;
      for (const s of itemStems) if (sourceStems.has(s)) hit += 1;
      const overlap = hit / itemStems.size;
      if (overlap < MIN_OVERLAP) findings.push(finding('ungrounded_item', item, `overlap:${Math.round(overlap * 100)}`));
    }
    const citedMedNames = citedFacts.flatMap((f) => (f.medicine ? [f.medicine.name, ...f.medicine.commonNames] : []));
    for (const name of medicineMentioned(item.text, inputs.medicineNames)) {
      const inSource = containsPhrase(source, name) || citedMedNames.some((n) => n.toLowerCase() === name.toLowerCase());
      if (!inSource) findings.push(finding('ungrounded_item', item, 'medicine'));
    }
    const sourceWords = new Set(words(source));
    for (const name of properNames(item.text)) {
      if (!sourceWords.has(name.toLowerCase()) && !sourceWords.has(stem(name.toLowerCase()))) {
        findings.push(finding('ungrounded_item', item, 'name'));
        break;
      }
    }

    // ── numbers ──
    if (phoneShapedRuns(item.text).length > 0) findings.push(finding('number_not_allowed', item, 'phone'));
    else {
      const allowed = numbersIn(source);
      for (const run of digitRuns(item.text)) {
        if (!allowed.has(run)) {
          findings.push(finding('number_not_allowed', item, 'number'));
          break;
        }
      }
    }

    // ── negation (what the patient said, clause by clause) ──
    if (item.section === 'talkedAbout') {
      const patientClauses = citedTurns.filter((t) => t.role === 'patient').flatMap((t) => clauses(t.text));
      const matched = patientClauses.filter((c) => {
        const shared = [...contentStems(c)].filter((s) => itemStems.has(s)).length;
        return shared >= Math.min(2, itemStems.size) && shared > 0;
      });
      if (matched.length > 0) {
        const itemNeg = hasNegation(item.text);
        const allNeg = matched.every(hasNegation);
        const noneNeg = matched.every((c) => !hasNegation(c));
        if ((itemNeg && noneNeg) || (!itemNeg && allNeg)) findings.push(finding('negation_mismatch', item));
      }
    }

    // ── medicine instructions ──
    const textWords = words(item.text);
    const lowered = item.text.toLowerCase();
    const mentionsMedicine = MED_CONTEXT_RE.test(item.text) || medicineMentioned(item.text, inputs.medicineNames).length > 0;
    if (mentionsMedicine) {
      for (let wi = 0; wi < textWords.length; wi += 1) {
        const s = stem(textWords[wi]);
        const action = MED_VERBS[s];
        if (!action) continue;
        if (action === 'stop' && /\bstop(?:ping)? (?:by|at|in)\b/.test(lowered)) continue;
        if (action === 'never') {
          findings.push(finding('med_instruction_unverified', item, 'never'));
          break;
        }
        const matchingMed = citedFacts.some((f) => f.medicine && f.medicine.action === action);
        if (!matchingMed) {
          findings.push(finding('med_instruction_unverified', item, action));
          break;
        }
      }
    }

    // ── promises, sensitive topics, jargon, style ──
    if (PROMISE_PATTERNS.some((re) => re.test(item.text))) findings.push(finding('promise_made', item));
    if (SENSITIVE_TERMS.some((term) => new RegExp(`(?<![a-z])${escapeRegExp(term)}`, 'i').test(item.text))) {
      findings.push(finding('sensitive_topic', item));
    }
    if (JARGON_FLAGGED.some((j) => textWords.includes(j))) findings.push(finding('jargon', item));
    if (/!/.test(item.text) || EMOJI_RE.test(item.text)) findings.push(finding('style', item));
  }

  // ── red flags ──
  const redFacts = inputs.facts.filter((f) => f.kind === 'escalation' || f.kind === 'check');
  for (const fact of redFacts) {
    const covered = summary.watchFor.some((w) => w.refs.includes(fact.id));
    if (!covered) findings.push({ code: 'red_flag_missing', section: 'watchFor', detail: fact.id.slice(0, 48) });
  }
  if (redFacts.length > 0) findings.push({ code: 'red_flag_present', section: 'watchFor' });

  // ── reading level ──
  const excluded = [...inputs.medicineNames, ...inputs.contacts.map((c) => c.label)];
  const reading = readingLevel(
    items.map((i) => i.text),
    excluded,
    L.sentenceMaxWords
  );
  if ((reading.grade !== null && reading.grade > L.gradeCeiling) || reading.longSentences > 0) {
    findings.push({ code: 'reading_level', section: 'text', detail: reading.grade !== null ? `grade:${reading.grade}` : `long:${reading.longSentences}` });
  }

  // ── the rendered text ──
  findings.push(...verifyRenderedText(rendered.text, inputs));

  const codes = CHECK_CODES.filter((c) => findings.some((f) => f.code === c));
  return { findings, codes, readingGrade: reading.grade };
}

/** The guardrails, the lock screen, total length and GSM-7 on the full text. */
export function verifyRenderedText(text: string, inputs: SummaryInputs): CheckFinding[] {
  const findings: CheckFinding[] = [];
  if (text.length > SUMMARY_LIMITS.totalMaxChars) findings.push({ code: 'structure', section: 'text', detail: `chars:${text.length}` });

  const firstLine = text.split('\n')[0] ?? '';
  if (/\d/.test(firstLine) || medicineMentioned(firstLine, inputs.medicineNames).length > 0 || firstLine.length > 140) {
    findings.push({ code: 'lock_screen', section: 'text' });
  }

  if (nonGsm7Count(text) > 0 || /[—–]/.test(text)) findings.push({ code: 'style', section: 'text', detail: 'encoding' });

  const copy = PATIENT_SUMMARY_COPY.en;
  const approvedLines = [
    ...fixedLines(inputs.lane),
    firstLine,
    ...Object.values(copy.headings),
    ...inputs.contacts.map(contactLine),
  ];
  const guard = enforcePatientResponseGuardrails({
    response: text,
    language: 'en',
    approvedLines,
    verifiedQuotes: inputs.verifiedQuotes,
  });
  if (guard.action !== 'allow') findings.push({ code: 'guardrail', section: 'text' });

  // A phone number that is not one of the contacts (the model is told never to write one).
  const allowed = inputs.contacts.map((c) => (c.phone ? c.phone.replace(/\D/g, '') : '')).filter((d) => d.length >= 7);
  for (const run of phoneShapedRuns(text)) {
    const d = run.replace(/\D/g, '');
    if (!allowed.some((a) => a.endsWith(d.slice(-10)) || d.endsWith(a.slice(-10)))) {
      findings.push({ code: 'number_not_allowed', section: 'text', detail: 'phone' });
      break;
    }
  }
  return findings;
}

/**
 * A reviewer's edited text: only what a person cannot be trusted to eyeball
 * (length, GSM-7, the lock-screen line, no em dashes). Numbers and wording are
 * the reviewer's call; they are not re-checked.
 */
export function verifyEditedText(text: string, inputs: Pick<SummaryInputs, 'medicineNames'>): CheckCode[] {
  const codes = new Set<CheckCode>();
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > SUMMARY_LIMITS.totalMaxChars + 200) codes.add('structure');
  const firstLine = trimmed.split('\n')[0] ?? '';
  if (/\d/.test(firstLine) || medicineMentioned(firstLine, inputs.medicineNames).length > 0 || firstLine.length > 140) {
    codes.add('lock_screen');
  }
  if (nonGsm7Count(trimmed) > 0 || /[—–]/.test(trimmed)) codes.add('style');
  return CHECK_CODES.filter((c) => codes.has(c));
}
