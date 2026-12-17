/**
 * Per-day call memory for the continuity note.
 *
 * The next call used to load exactly ONE note — the single most recent. So when
 * a patient asked Heather to call back in a few minutes, the callback opened
 * with no idea that conversation had happened and ran the day's protocol from
 * the top.
 *
 * A day can hold several attempts: a retry after no answer, or a callback the
 * patient asked for. Those attempts are one continuous conversation from the
 * patient's side, so they are carried together and labelled the way the rest of
 * the product labels a call — "Day 2 · Call 2". Once the day is over, that whole
 * day rolls forward as the previous day's memory.
 *
 * Bounded by construction: at most MAX_ATTEMPTS_CARRIED notes for today plus
 * the previous day, and a hard character cap, so the prompt cannot grow with
 * the number of retries.
 */
import {
  parseStructuredCallSummary,
  type StructuredCallSummary,
} from '../../storage/src/types/call-summary';
import { DEFAULT_PATIENT_TIMEZONE } from '../../storage/src/lib/local-time';
import { formatPatientLocalClock } from './patient-memory-v2';

/** Attempts from one day carried into the prompt. Beyond this, the oldest drop. */
const MAX_ATTEMPTS_CARRIED = 4;

/** Ceiling for the whole composed block, regardless of attempt count. */
export const MAX_ATTEMPT_MEMORY_CHARS = 1600;

export type CallSummaryRow = {
  summary: string;
  structured?: unknown;
  generatedAt?: Date | string | null;
  /** The call this note came from — how escalations are matched to it. */
  sourceTranscriptId?: string | null;
};

/** An alert raised during a call, carried alongside that call's note. */
export type CallEscalation = {
  transcriptId?: string | null;
  level?: string | null;
  promptType?: string | null;
  reason?: string | null;
};

export type CallAttemptMemory = {
  /** Composed text for the RECENT CONTACT block. */
  text: string;
  /** Structured items from the most recent attempt — what drives "raised at". */
  structured: StructuredCallSummary | null;
  /** How many of today's calls are represented. 0 means this is a fresh day. */
  attemptsToday: number;
  /** When the most recent call happened, for the opening line. */
  lastCallAt: Date | null;
  /** "about 10 minutes ago" / "about 3 hours ago" / "2 days ago". */
  lastCallPhrase: string | null;
  /** True when the gap is small enough that a full introduction is wrong. */
  shortGap: boolean;
};

/** Gap under this reads as the same conversation continuing. */
export const SHORT_GAP_MS = 60 * 60 * 1000;

/**
 * How long ago the last call was, in the units a person would use: minutes
 * under an hour, hours under a day, then days. Heather says this out loud, so
 * it is deliberately approximate — "about 10 minutes ago", never "9.4 minutes".
 */
export function describeGap(fromMs: number): string {
  // Under three quarters of a minute is "just now" — rounding first would call
  // 30 seconds "about a minute ago", which sounds off when they only just hung up.
  if (fromMs < 45_000) return 'just now';

  const minutes = Math.round(fromMs / 60000);
  if (minutes <= 1) return 'about a minute ago';
  if (minutes < 60) return `about ${minutes} minutes ago`;

  const hours = Math.round(fromMs / 3_600_000);
  if (hours < 24) return hours === 1 ? 'about an hour ago' : `about ${hours} hours ago`;

  const days = Math.round(fromMs / 86_400_000);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Local midnight key, so "same day" matches how a person reads a clock. */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * Whole days between the protocol start and a moment, both at local midnight —
 * the same convention the call schedule uses, so "Day 2" means the same thing
 * in the prompt as it does on the dashboard.
 */
export function protocolDayFor(
  protocolStartDate: Date | string | null | undefined,
  at: Date
): number | null {
  const start = toDate(protocolStartDate);
  if (!start) return null;
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const day = Math.round((midnight(at) - midnight(start)) / 86_400_000);
  return day >= 0 ? day : null;
}

/**
 * Compose the continuity text from a patient's recent call notes.
 *
 * `rows` must be newest-first (as listByPatientId returns them). Returns null
 * when there is nothing worth carrying, so callers can leave the block out
 * entirely rather than emitting an empty heading.
 */
/** "2:34 PM" on the patient's clock. */
function clockIn(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/**
 * The call's actual clock (2026-08-20): Heather had no explicit current
 * date/time on the fast path — the only clock line lived in the memory agenda,
 * which loads late (deferred enrichment) or not at all. Rendered PHI-free so it
 * can ride the public session modules from the first turn.
 */
export function buildCurrentClockPromptBlock(
  now: Date = new Date(),
  timeZone: string = DEFAULT_PATIENT_TIMEZONE
): string {
  const { display, partOfDay } = formatPatientLocalClock(now, timeZone);
  return [
    "=== CURRENT DATE AND TIME (patient's local) ===",
    `${display} (${partOfDay}).`,
    'This is the call\'s actual clock — use it for "today", "tonight", "yesterday", and morning/evening framing. Never guess or invent the date or time. Any call times listed in the earlier-calls memory are on this same clock.',
  ].join('\n');
}

/** YYYY-MM-DD on the patient's clock (en-CA renders ISO order). */
function localYmd(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** Whole days from `now` to `then`, both at the patient's local midnight. */
function localDaysFromNow(now: Date, then: Date, timeZone: string): number {
  const a = new Date(`${localYmd(now, timeZone)}T00:00:00Z`).getTime();
  const b = new Date(`${localYmd(then, timeZone)}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86_400_000);
}

function describeDaysFromNow(n: number): string {
  if (n <= 0) return 'later today';
  if (n === 1) return 'tomorrow';
  return `${n} days from now`;
}

/**
 * Next scheduled call (2026-08-24): tells Heather when the patient's next call
 * is and instructs her, before wrap-up, to say the day and how far away it is
 * and ask what time works — then move that one call with set_next_call_time.
 * PHI-free (a date and a time only), but the schedule is patient-specific, so
 * callers ride it on the identity-gated session modules. Returns null for a
 * same-day next call (a retry) — there is no future day to negotiate a time for.
 */
export function buildNextScheduledCallPromptBlock(
  scheduledAt: Date | string | null | undefined,
  now: Date = new Date(),
  timeZone: string = DEFAULT_PATIENT_TIMEZONE
): string | null {
  const at = toDate(scheduledAt);
  if (!at) return null;
  const daysAway = localDaysFromNow(now, at, timeZone);
  if (daysAway < 1) return null;

  const dateLabel = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(at);
  const distance = describeDaysFromNow(daysAway);
  const currentTime = clockIn(at, timeZone);

  return [
    '=== NEXT SCHEDULED CALL (after wrap-up) ===',
    `The patient's next scheduled call is on ${dateLabel} — ${distance}. It is currently set for around ${currentTime}.`,
    `This is the LAST beat of the call — it comes AFTER your normal wrap-up. First do your usual close (recap, answer any last questions, agree on next steps). Then, just before you say goodbye, warmly let them know when their next call is — the day and how far away it is (for example, "before I let you go — your next call is ${dateLabel}, that's ${distance}").`,
    'Then ask, conversationally, what time that day works best for them. If they name a time, call set_next_call_time with it so that call already on the schedule moves to their preferred time, and confirm the new time back to them. Only say a time is set after the tool confirms it; if they have no preference, leave it as is. Keep it light and natural — one brief exchange, then say goodbye and end the call.',
  ].join('\n');
}

export function buildCallAttemptMemory(input: {
  rows: CallSummaryRow[];
  protocolStartDate?: Date | string | null;
  /** Alerts raised across these calls, matched to a call by transcript id. */
  escalations?: CallEscalation[];
  now?: Date;
  /** Patient's scheduling timezone — call times are rendered on this clock. */
  timeZone?: string;
}): CallAttemptMemory | null {
  const now = input.now ?? new Date();
  const timeZone = input.timeZone ?? DEFAULT_PATIENT_TIMEZONE;
  const usable = input.rows.filter((r) => r && typeof r.summary === 'string' && r.summary.trim());
  if (usable.length === 0) return null;

  const todayKey = dayKey(now);
  const byDay = new Map<string, CallSummaryRow[]>();
  for (const row of usable) {
    const at = toDate(row.generatedAt) ?? now;
    const key = dayKey(at);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key)!.push(row);
  }

  const todayRows = (byDay.get(todayKey) ?? []).slice(0, MAX_ATTEMPTS_CARRIED);
  // Most recent day that is not today — the day being rolled forward.
  const priorKey = [...byDay.keys()].find((key) => key !== todayKey);
  const priorRows = priorKey ? (byDay.get(priorKey) ?? []).slice(0, MAX_ATTEMPTS_CARRIED) : [];

  // Alerts raised during a call belong to that call's memory. They live in a
  // different table from the note, and the note is written by a model reading
  // the transcript, so an escalation was never guaranteed to survive into the
  // next call — the swollen leg could be raised, paged, and then forgotten.
  const escalationsByTranscript = new Map<string, CallEscalation[]>();
  for (const escalation of input.escalations ?? []) {
    const key = escalation.transcriptId;
    if (!key) continue;
    if (!escalationsByTranscript.has(key)) escalationsByTranscript.set(key, []);
    escalationsByTranscript.get(key)!.push(escalation);
  }

  const renderEscalations = (row: CallSummaryRow): string => {
    const raised = row.sourceTranscriptId
      ? escalationsByTranscript.get(row.sourceTranscriptId) ?? []
      : [];
    if (raised.length === 0) return '';
    const described = raised
      .map((e) => {
        const what = (e.promptType || e.reason || 'concern').replace(/_/g, ' ').trim();
        const level = (e.level || '').trim();
        return level ? `${what} (${level})` : what;
      })
      .join('; ');
    return ` ALERT RAISED on this call: ${described} — already sent to the care team, so follow up on it rather than raising it again.`;
  };

  const label = (at: Date, callNumber: number, total: number): string => {
    const day = protocolDayFor(input.protocolStartDate, at);
    const dayPart = day != null ? `Day ${day}` : 'Today';
    // Exact time of the call, on the patient's clock (2026-08-20): "about 2
    // hours ago" alone left Heather unable to say WHEN the last call was.
    const when = `${clockIn(at, timeZone)}, ${describeGap(Math.max(0, now.getTime() - at.getTime()))}`;
    // A single call needs no call number; numbering one item invites the model
    // to wonder what happened on the others.
    return total > 1 ? `${dayPart} · Call ${callNumber} (${when})` : `${dayPart} (${when})`;
  };

  const sections: string[] = [];

  if (todayRows.length > 0) {
    // Oldest first, so the numbering reads in the order they happened.
    const chronological = [...todayRows].reverse();
    sections.push(
      chronological.length > 1
        ? `EARLIER TODAY — ${chronological.length} calls already happened. Do not restart the day's check-in; continue from where it stopped.`
        : 'EARLIER TODAY:'
    );
    chronological.forEach((row, index) => {
      const at = toDate(row.generatedAt) ?? now;
      sections.push(
        `${label(at, index + 1, chronological.length)}: ${row.summary.trim()}${renderEscalations(row)}`
      );
    });
  }

  if (priorRows.length > 0) {
    // The previous day is only summarised once it is genuinely over, which is
    // exactly what starting a later day's call proves. Until then each call
    // keeps its own note and the next call reads the one before it — a day is
    // never rolled up while more of its calls could still happen.
    const chronological = [...priorRows].reverse();
    sections.push(todayRows.length > 0 ? '\nPREVIOUS DAY:' : 'LAST CALL:');
    chronological.forEach((row, index) => {
      const at = toDate(row.generatedAt) ?? now;
      sections.push(
        `${label(at, index + 1, chronological.length)}: ${row.summary.trim()}${renderEscalations(row)}`
      );
    });
  }

  if (sections.length === 0) return null;

  let text = sections.join('\n');
  if (text.length > MAX_ATTEMPT_MEMORY_CHARS) {
    const slice = text.slice(0, MAX_ATTEMPT_MEMORY_CHARS);
    const lastBreak = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('. '));
    text = (lastBreak > 0 ? slice.slice(0, lastBreak) : slice).trim();
  }

  const lastCallAt = toDate(usable[0].generatedAt);
  const gapMs = lastCallAt ? Math.max(0, now.getTime() - lastCallAt.getTime()) : null;

  return {
    text,
    // The newest note's items drive the per-topic "raise it here" ordering.
    structured: parseStructuredCallSummary(usable[0].structured),
    attemptsToday: todayRows.length,
    lastCallAt,
    lastCallPhrase: gapMs == null ? null : describeGap(gapMs),
    shortGap: gapMs != null && gapMs < SHORT_GAP_MS,
  };
}

/**
 * The opening instruction for a call that follows a recent one.
 *
 * A patient who spoke to Heather ten minutes ago should not be introduced to
 * her again from scratch; one who last spoke three days ago should be. The
 * phrase is stated in the units a person uses, so a callback opens with "we
 * spoke about ten minutes ago" rather than a full re-introduction.
 */
export function buildOpeningInstruction(memory: CallAttemptMemory | null): string | null {
  if (!memory?.lastCallPhrase) return null;

  if (memory.shortGap) {
    return (
      `OPENING — you spoke with this patient ${memory.lastCallPhrase}. Keep it to one short line: ` +
      `say who you are in a few words, say you spoke ${memory.lastCallPhrase}, and go straight to ` +
      `what was left unfinished. Do NOT give your full introduction, do NOT re-explain what you do, ` +
      `and do NOT restart the check-in from the beginning.`
    );
  }

  return (
    `OPENING — your last call with this patient was ${memory.lastCallPhrase}. Give your normal full ` +
    `introduction, and mention when you last spoke ("we spoke ${memory.lastCallPhrase}").`
  );
}
