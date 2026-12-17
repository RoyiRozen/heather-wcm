/**
 * Teach-back v2 key points: what a patient should be able to say back, per
 * topic, extracted from THEIR discharge instructions. Deterministic — every key
 * point keeps its source span so a reviewer can see exactly which sentence it
 * came from, and nothing is invented when a section is absent.
 *
 * Handles the AVS elements Royi listed:
 *   - medication table START / CHANGE / CONTINUE / STOP (structured lines with a
 *     directive, or a "We have prescribed you …" sentence),
 *   - booked appointments (a date/provider) vs referrals the patient must book,
 *   - "results pending".
 */
import type { TeachBackTopic } from './topics';

export interface KeyPoint {
  id: string;
  topic: TeachBackTopic;
  /** Plain-language expected answer, trimmed from the source. */
  expected: string;
  source: { start: number; end: number; text: string };
  /** FOLLOW_UP_APPOINTMENTS only. */
  booking?: 'booked' | 'to_book';
  /** Medication topics only. */
  directive?: 'start' | 'change' | 'continue' | 'stop';
}

export interface StructuredMedication {
  line: string;
  directive?: 'start' | 'change' | 'continue' | 'stop' | null;
}

export interface StructuredFollowUp {
  specialty?: string | null;
  provider?: string | null;
  date?: string | null;
  location?: string | null;
  phone?: string | null;
}

const MAX_PER_TOPIC = 6;

/** Heading line → topic (Dele's section titles and common AVS headings). */
export function headingTopic(line: string): TeachBackTopic | 'medications_for_comfort' | null {
  const l = line.toLowerCase();
  if (/return to|call 911|come back|seek care immediately|warning signs/.test(l)) return 'RETURN_PRECAUTIONS';
  if (/follow-?\s?up/.test(l)) return 'FOLLOW_UP_APPOINTMENTS';
  if (/stop taking|medication changes|changes? to your medic|medicines? to stop/.test(l)) return 'MEDICATIONS_CHANGE_STOP';
  if (/antibiotic|new medic|prescri|medicines? to start|start taking/.test(l)) return 'MEDICATIONS_START';
  if (/medications? for comfort|managing your pain/.test(l)) return 'medications_for_comfort';
  if (/pending|results? (to come|not yet)/.test(l)) return 'PENDING_RESULTS';
  if (/managing|self-care|caring for|at home|general advice|what to expect|important/.test(l)) return 'HOME_CARE';
  if (/visit|diagnosis|your ed/.test(l)) return 'DIAGNOSIS_AND_UNCERTAINTY';
  return null;
}

function isHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.startsWith('- ') || t.startsWith('|')) return false;
  if (t.startsWith('#')) return true;
  return t.length <= 90 && !/[.!?]$/.test(t.replace(/:$/, ''));
}

const PENDING_RE = /\b(pending|not (yet )?back|culture was sent|final (read|report|result)|will (call|contact) you (with|if))\b/i;
const UNCERTAINTY_RE = /\b(cannot rule out|can't rule out|does not guarantee|not zero|take time to declare|not (be )?(able to )?rule out)\b/i;
const BOOKED_RE = /\b(\d{1,2}\/\d{1,2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|at \d{1,2}(:\d{2})?\s?(am|pm)|appointment (is|has been) (scheduled|booked|made))\b/i;

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

function clean(text: string): string {
  return (
    text
      .replace(/^[-•*]\s*/, '')
      .replace(/\*\*\*/g, '___')
      .trim()
      // ED pilot program (F7): drop a dangling list conjunction ("Acetaminophen (Tylenol), or").
      .replace(/[\s,;:]+(?:or|and)$/i, '')
      .trim()
  );
}

/**
 * Extract key points from one discharge-instruction document (plain text or
 * the markdown the upload produces) plus optional structured AVS pieces.
 */
export function extractKeyPoints(input: {
  text: string;
  medications?: StructuredMedication[];
  followUps?: StructuredFollowUp[];
  diagnosis?: string | null;
}): KeyPoint[] {
  const text = input.text ?? '';
  const out: KeyPoint[] = [];
  const add = (topic: TeachBackTopic, expected: string, start: number, extra: Partial<KeyPoint> = {}) => {
    const e = clean(expected);
    if (!e || out.some((k) => k.topic === topic && k.expected === e)) return;
    if (out.filter((k) => k.topic === topic).length >= MAX_PER_TOPIC) return;
    out.push({
      id: `kp:${topic.toLowerCase()}:${slug(e)}`,
      topic,
      expected: e,
      source: { start, end: start + expected.length, text: expected },
      ...extra,
    });
  };

  // Walk the document: headings pick a topic, the lines under them are its points.
  let section: TeachBackTopic | 'medications_for_comfort' | null = 'DIAGNOSIS_AND_UNCERTAINTY';
  let offset = 0;
  for (const rawLine of text.split('\n')) {
    const start = offset;
    offset += rawLine.length + 1;
    const line = rawLine.trim();
    if (!line) continue;
    if (isHeading(line)) {
      section = headingTopic(line.replace(/^#+\s*/, '')) ?? section;
      continue;
    }
    // Cross-cutting patterns win over the section they sit in.
    if (PENDING_RE.test(line)) add('PENDING_RESULTS', line, start);
    if (UNCERTAINTY_RE.test(line)) add('DIAGNOSIS_AND_UNCERTAINTY', line, start);

    if (section === 'medications_for_comfort') {
      add('HOME_CARE', line, start);
    } else if (section === 'FOLLOW_UP_APPOINTMENTS') {
      if (!PENDING_RE.test(line)) add('FOLLOW_UP_APPOINTMENTS', line, start, { booking: BOOKED_RE.test(line) ? 'booked' : 'to_book' });
    } else if (section === 'MEDICATIONS_START') {
      add('MEDICATIONS_START', line, start, { directive: 'start' });
    } else if (section === 'MEDICATIONS_CHANGE_STOP') {
      add('MEDICATIONS_CHANGE_STOP', line, start, { directive: /\bstop/i.test(line) ? 'stop' : 'change' });
    } else if (section && section !== 'PENDING_RESULTS') {
      if (section === 'DIAGNOSIS_AND_UNCERTAINTY' && out.filter((k) => k.topic === section).length >= 3) continue;
      add(section, line, start);
    }
  }

  // "We have prescribed you X…" outside a medication section still counts.
  for (const m of text.matchAll(/We have prescribed you [^.\n]+\.[^.\n]*\./g)) {
    add('MEDICATIONS_START', m[0], m.index ?? 0, { directive: 'start' });
  }

  // Structured AVS medication table.
  for (const med of input.medications ?? []) {
    const d = med.directive ?? null;
    if (d === 'start') add('MEDICATIONS_START', `START: ${med.line}`, -1, { directive: 'start' });
    else if (d === 'change' || d === 'stop') add('MEDICATIONS_CHANGE_STOP', `${d.toUpperCase()}: ${med.line}`, -1, { directive: d });
  }

  // Structured follow-ups: booked when a date is set, otherwise a referral to book.
  for (const f of input.followUps ?? []) {
    const who = [f.specialty, f.provider].filter(Boolean).join(' — ') || 'Follow-up';
    const booked = Boolean(f.date);
    const line = booked
      ? `${who} on ${f.date}${f.location ? ` at ${f.location}` : ''}${f.phone ? ` (${f.phone})` : ''}`
      : `Book ${who}${f.phone ? ` — call ${f.phone}` : ''}`;
    add('FOLLOW_UP_APPOINTMENTS', line, -1, { booking: booked ? 'booked' : 'to_book' });
  }

  if (input.diagnosis && !out.some((k) => k.topic === 'DIAGNOSIS_AND_UNCERTAINTY')) {
    add('DIAGNOSIS_AND_UNCERTAINTY', `Diagnosis: ${input.diagnosis}`, -1);
  }
  return out;
}

/** Topics that have at least one key point — only these are assessed. */
export function topicsWithKeyPoints(points: KeyPoint[]): TeachBackTopic[] {
  return [...new Set(points.map((p) => p.topic))];
}
