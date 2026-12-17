/**
 * Day-level rollup of a patient's calls.
 *
 * Continuity notes are written one per CALL, and a day can hold several of them:
 * the scheduled check-in, its retries, and any callback the patient asked for.
 * The test lab's "Day X" card showed exactly one of those, so a day with a retry
 * or a callback read as though the rest of it never happened.
 *
 * A day is rolled up only once it is CLOSED, because a day that can still take
 * another call is not finished being summarized. Two things close it:
 *
 *   - the day is OVER — a later day's call proves it, the same evidence
 *     `call-attempt-memory` uses to roll a day forward into the prompt;
 *   - the per-day CALL CAP is reached (MAX_CALLS_PER_DAY) — no further call can
 *     land on that day, so it is finished early.
 *
 * Cost is bounded: at most MAX_DAYS_CLOSED_PER_RUN model calls per invocation, a
 * day is written once, and a single-call day is copied rather than re-summarized.
 */
import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { patientCallSummaryRepository } from '../../storage/src/repositories/patient-call-summary-repository';
import { patientDaySummaryRepository } from '../../storage/src/repositories/patient-day-summary-repository';
import {
  MAX_CALLS_PER_DAY,
  patientProtocolRepository,
} from '../../storage/src/repositories/patient-protocol-repository';
import {
  parseStructuredCallSummary,
  type StructuredCallSummary,
} from '../../storage/src/types/call-summary';
import { capText, isLastCallSummaryEnabled } from './call-summary-config';
import { protocolDayFor } from './call-attempt-memory';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('day-call-summary');

/** A day covers up to MAX_CALLS_PER_DAY calls, so it gets more room than one note. */
export const MAX_DAY_SUMMARY_CHARS = 700;

/** Model calls one invocation may make. Older due days are closed on later runs. */
export const MAX_DAYS_CLOSED_PER_RUN = 3;

/** How many recent call notes to look at when deciding which days are due. */
const NOTES_SCANNED = 24;

export type DayCloseReason = 'day_over' | 'call_limit';

export type DayCallNote = {
  summary: string;
  structured?: unknown;
  generatedAt?: Date | string | null;
  effectiveDay?: string | null;
  sourceTranscriptId?: string | null;
};

/** Local YYYY-MM-DD — the day a person would say they were called on. */
export function dayKeyOf(at: Date): string {
  const month = `${at.getMonth() + 1}`.padStart(2, '0');
  const day = `${at.getDate()}`.padStart(2, '0');
  return `${at.getFullYear()}-${month}-${day}`;
}

/** Local midnight for a YYYY-MM-DD key, or null if it is not one. */
export function dateFromDayKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/**
 * Which day a note belongs to. Prefers the recorded day and falls back to when
 * it was written, so notes stored before 0068 still group.
 */
export function effectiveDayOf(note: DayCallNote): string | null {
  if (typeof note.effectiveDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(note.effectiveDay)) {
    return note.effectiveDay;
  }
  if (!note.generatedAt) return null;
  const at = note.generatedAt instanceof Date ? note.generatedAt : new Date(note.generatedAt);
  return Number.isNaN(at.getTime()) ? null : dayKeyOf(at);
}

/**
 * Group notes by day, oldest call first within each day so the rollup reads in
 * the order the calls happened. Days come back newest first.
 */
export function groupNotesByDay(notes: DayCallNote[]): Map<string, DayCallNote[]> {
  const byDay = new Map<string, DayCallNote[]>();
  for (const note of notes) {
    if (!note || typeof note.summary !== 'string' || !note.summary.trim()) continue;
    const key = effectiveDayOf(note);
    if (!key) continue;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key)!.push(note);
  }

  const ordered = new Map<string, DayCallNote[]>();
  for (const key of [...byDay.keys()].sort().reverse()) {
    const rows = [...byDay.get(key)!].sort((a, b) => {
      const at = (n: DayCallNote) => new Date(n.generatedAt ?? 0).getTime();
      return at(a) - at(b);
    });
    ordered.set(key, rows);
  }
  return ordered;
}

/**
 * Whether a day can be rolled up yet, and why.
 *
 * `callsOnDay` is the number of calls ON THE BOOKS for that day, not the number
 * of notes — a day can hit the cap with four calls of which only two were
 * answered, and it is still closed.
 */
export function shouldCloseDay(input: {
  day: string;
  today: string;
  callsOnDay?: number;
  maxCallsPerDay?: number;
}): { close: boolean; reason: DayCloseReason | null } {
  if (input.day < input.today) return { close: true, reason: 'day_over' };
  const cap = input.maxCallsPerDay ?? MAX_CALLS_PER_DAY;
  if (input.day === input.today && (input.callsOnDay ?? 0) >= cap) {
    return { close: true, reason: 'call_limit' };
  }
  // A day in the future has not happened; today with slots left can still change.
  return { close: false, reason: null };
}

export function buildDaySummaryPrompt(input: { dayLabel: string; notes: DayCallNote[] }): string {
  const calls = input.notes
    .map((note, index) => `Call ${index + 1}: ${note.summary.trim()}`)
    .join('\n');

  return `You are merging the continuity notes from EVERY call Heather (an AI heart-failure care companion) had with one patient on a single day into ONE note covering the whole day. Heather reads it at the start of a LATER day's call.

The calls below are one continuous conversation from the patient's side — a check-in, its retries, and any callback they asked for. Do not narrate them as separate events; say what the DAY came to.

Return ONLY a JSON object with exactly these two keys:

{
  "note": "<3-4 sentences, at most ~600 characters, plain prose>",
  "items": [ { "topic": "<topic>", "detail": "<one short sentence>", "openLoop": <true|false> } ]
}

"note" rules:
- Use ONLY facts stated in the notes below. Do not infer, invent, or add clinical values.
- This is CONTEXT, not chart truth. Do not imply an escalation, diagnosis, or instruction.
- Where a later call updates an earlier one, state the LATER position — if a dose was missed in the morning and taken by the evening, the day ends with it taken.
- Keep anything left unresolved at the end of the day. That is the part of the day that matters most for the next call.
- Where the notes conflict and nothing resolves them, say both rather than picking one.
- Begin with the patient's first name if it appears.
- Neutral, factual tone.

"items" rules — these let Heather raise each thing at the right moment of the next call instead of reciting them at the start:
- One entry per thing still worth carrying forward at the END of the day. Usually 2-5. Use [] if the day carried nothing forward.
- "topic" MUST be one of: symptoms, weight, medications, appointments, fluids_sodium, misc.
- Drop items a later call in the same day already closed out.
- "openLoop" is true when it was still unresolved when the day ended.
- "detail" is one short sentence in plain language. No dosing, no instruction.

${input.dayLabel} — ${input.notes.length} calls:
${calls}`;
}

/** Pull the note + items back out of the model's JSON, tolerating non-JSON prose. */
export function parseDaySummaryResponse(raw: string): {
  note: string;
  structured: StructuredCallSummary | null;
} {
  const text = (raw ?? '').trim();
  if (!text) return { note: '', structured: null };

  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return { note: capText(text, MAX_DAY_SUMMARY_CHARS), structured: null };
  }

  try {
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as {
      note?: unknown;
      items?: unknown;
    };
    const note = typeof parsed.note === 'string' ? capText(parsed.note, MAX_DAY_SUMMARY_CHARS) : '';
    return {
      note: note || capText(text, MAX_DAY_SUMMARY_CHARS),
      structured: parseStructuredCallSummary({ items: parsed.items }),
    };
  } catch {
    return { note: capText(text, MAX_DAY_SUMMARY_CHARS), structured: null };
  }
}

/**
 * The rollup for a day with no model available: the calls in order, labelled.
 *
 * Deliberately not a summary — it is every note, capped. Losing the merge is
 * better than losing the day, and a day of one call needs no merge at all.
 */
export function composeDaySummaryWithoutModel(notes: DayCallNote[]): {
  note: string;
  structured: StructuredCallSummary | null;
} {
  if (notes.length === 1) {
    return {
      note: capText(notes[0].summary, MAX_DAY_SUMMARY_CHARS),
      structured: parseStructuredCallSummary(notes[0].structured),
    };
  }

  const text = notes
    .map((note, index) => `Call ${index + 1}: ${note.summary.trim()}`)
    .join(' ');

  // Items from every call, later ones last, de-duplicated on topic + detail so a
  // thing mentioned on two calls is carried once.
  const seen = new Set<string>();
  const items = notes
    .flatMap((note) => parseStructuredCallSummary(note.structured)?.items ?? [])
    .filter((item) => {
      const key = `${item.topic}:${item.detail.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  return {
    note: capText(text, MAX_DAY_SUMMARY_CHARS),
    structured: items.length > 0 ? { items } : null,
  };
}

/** Merge a day's notes into one, using the model when there is more than one call. */
export async function summarizeDay(input: {
  dayLabel: string;
  notes: DayCallNote[];
}): Promise<{ note: string; structured: StructuredCallSummary | null; model: string | null }> {
  // One call is already the day's note; a model round-trip would only paraphrase
  // it, at the cost of a request and a chance to drift from what was said.
  if (input.notes.length <= 1 || !process.env.OPENAI_API_KEY) {
    return { ...composeDaySummaryWithoutModel(input.notes), model: null };
  }

  try {
    const client = new OpenAIClient(process.env.OPENAI_API_KEY, resolveLlmModel('day_call_summary').model);
    const response = await client.chat({
      feature: 'day_call_summary',
      messages: [{ role: 'user', content: buildDaySummaryPrompt(input) }],
      temperature: 0,
      maxTokens: 400,
      response_format: { type: 'json_object' },
      reasoningEffort: resolveLlmModel('day_call_summary').reasoningEffort,
    });
    const { note, structured } = parseDaySummaryResponse(response.message.content ?? '');
    if (!note) return { ...composeDaySummaryWithoutModel(input.notes), model: null };
    return { note, structured, model: response.model ?? client.model };
  } catch (error) {
    logger.error('Day summary model call failed; falling back to the joined notes', error);
    return { ...composeDaySummaryWithoutModel(input.notes), model: null };
  }
}

/**
 * Roll up every day that has closed since the last run.
 *
 * Called after a call's own note is written, which is the moment both closing
 * conditions can newly become true: that call may be the one that proves an
 * earlier day is over, or the one that fills the day's last slot.
 *
 * Best-effort by contract — a failure here must never affect the call.
 */
export async function closeDueDaySummaries(input: {
  patientId: string;
  /** The patient's effective now: simulated under the test-lab clock. */
  now: Date;
}): Promise<Array<{ day: string; reason: DayCloseReason; callCount: number }>> {
  if (!isLastCallSummaryEnabled()) return [];

  const notes = await patientCallSummaryRepository.listByPatientId(input.patientId, NOTES_SCANNED);
  const byDay = groupNotesByDay(notes);
  if (byDay.size === 0) return [];

  const today = dayKeyOf(input.now);
  // Only today can close on the cap, and only today needs the schedule queried.
  const callsToday = byDay.has(today)
    ? await patientProtocolRepository
        .countCallsOnDay(input.patientId, input.now)
        .catch(() => 0)
    : 0;

  const due: Array<{ day: string; reason: DayCloseReason; notes: DayCallNote[] }> = [];
  for (const [day, dayNotes] of byDay) {
    const { close, reason } = shouldCloseDay({ day, today, callsOnDay: callsToday });
    if (close && reason) due.push({ day, reason, notes: dayNotes });
  }
  if (due.length === 0) return [];

  // One batched read rather than one per day: most days are already written.
  const existing = await patientDaySummaryRepository.findByPatientAndDays(
    input.patientId,
    due.map((entry) => entry.day)
  );
  const existingByDay = new Map(existing.map((row) => [row.day, row]));

  // A stored rollup is stale only if the day has since gained a call — which can
  // happen when a cap-closed day frees a slot, or a note arrives late.
  const pending = due
    .filter((entry) => {
      const row = existingByDay.get(entry.day);
      return !row || row.callCount !== entry.notes.length;
    })
    .slice(0, MAX_DAYS_CLOSED_PER_RUN);
  if (pending.length === 0) return [];

  const protocols = await patientProtocolRepository
    .findActiveByPatientId(input.patientId)
    .catch(() => []);
  // Earliest-starting active protocol is the care one; ad-hoc is created later,
  // when the first one-off call is booked.
  const careProtocol = [...protocols].sort(
    (a, b) => new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
  )[0];

  const written: Array<{ day: string; reason: DayCloseReason; callCount: number }> = [];
  for (const entry of pending) {
    const at = dateFromDayKey(entry.day);
    const protocolDay = at ? protocolDayFor(careProtocol?.startDate ?? null, at) : null;
    const dayLabel = protocolDay != null ? `Day ${protocolDay}` : entry.day;

    const { note, structured, model } = await summarizeDay({ dayLabel, notes: entry.notes });
    if (!note) continue;

    await patientDaySummaryRepository.upsert({
      patientId: input.patientId,
      day: entry.day,
      protocolDay,
      summary: note,
      structured,
      callCount: entry.notes.length,
      closedReason: entry.reason,
      model,
    });
    written.push({ day: entry.day, reason: entry.reason, callCount: entry.notes.length });
  }

  if (written.length > 0) {
    logger.info('Closed day summaries', { patientId: input.patientId, written });
  }
  return written;
}
