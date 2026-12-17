/**
 * The patient-facing care-loop agenda (close the loop, C6.1). Pure.
 *
 * buildLoopAgendaBlock turns a patient's loops into a short, honest status the
 * conversation can use, in this order (each section only if non-empty):
 *   DONE FOR THE PATIENT: what Heather finished since the last contact. Verified
 *     closes use the kind's `done` line; the patient's own report uses the
 *     "you told me" line. Closes the patient witnessed themselves (the visit
 *     happened, the pickup, the delivery, the nurse came) are not news and are
 *     left out. Open loops with a booked milestone (visit booked, medicine
 *     ready, delivery date) are told too.
 *   NEED FROM THE PATIENT: at most `maxAsks` plain questions, only for Invert
 *     kinds with an open ask, most urgent first.
 *   IN PROGRESS: one line with a count; the items are not listed.
 *
 * Only the loop labels already in the kind templates (visit, place, item)
 * appear; never a result value, a member id, a payer code, or a name. Labels
 * are scrubbed of long digit runs defensively. The block is capped at
 * `maxChars`: asks are kept first, then done lines (newest first), then the
 * in-progress line; dropped done lines are summarized as a count.
 *
 * renderPatientReceiptText is the daily receipt text (C6.3).
 */
import type { CareLoopKind, CareLoopStatus, CareLoopVerifiedBy } from '../../storage/src/schema';
import { CARE_LOOP_KIND_SPECS, renderLoopTemplate, type CareLoopLanguage } from './care-loop-kinds';

export interface AgendaLoop {
  id: string;
  kind: CareLoopKind;
  status: CareLoopStatus;
  closure?: { verifiedBy: CareLoopVerifiedBy; evidenceKey?: string } | null;
  closedAt?: Date | null;
  details: Record<string, unknown>;
  titleParams?: Record<string, string> | null;
}

export interface AgendaOptions {
  language: CareLoopLanguage;
  maxAsks?: number;
  maxChars?: number;
  /** The last completed contact with the patient; closes before it were already told. Null = never told. */
  since?: Date | null;
  timeZone?: string;
}

const WORKABLE: readonly CareLoopStatus[] = ['open', 'working', 'waiting_external'];

/** Closes the patient saw happen themselves: telling them is not news. */
const PATIENT_WITNESSED = new Set([
  'visit_attended_ehr',
  'visit_attended_third_party_call',
  'visit_attended_care_team',
  'ehr_visit_fulfilled',
  'clinic_confirmed_attendance',
  'pharmacy_confirmed_pickup',
  'supplier_confirmed_delivery',
  'agency_confirmed_start_of_care',
]);

const ASK_OVERRIDES: Record<string, Record<CareLoopLanguage, string>> = {
  ask_book_visit: {
    en: '{place} only books visits with the patient on the phone. Could you call them to set up your {label} visit?',
    es: '{place} solo programa citas hablando con el paciente. ¿Podría llamarles para hacer su cita de {label}?',
  },
};

const HEADERS = {
  done: 'DONE FOR THE PATIENT (tell them):',
  need: 'NEED FROM THE PATIENT (ask, one at a time):',
  progress: 'IN PROGRESS (do not list unless asked):',
} as const;

const PROGRESS_LINE: Record<CareLoopLanguage, (n: number) => string> = {
  en: (n) => `I'm still working on ${n} other ${n === 1 ? 'thing' : 'things'} for you.`,
  es: (n) => `Sigo trabajando en ${n} ${n === 1 ? 'cosa más' : 'cosas más'} para usted.`,
};

const MORE_DONE_LINE: Record<CareLoopLanguage, (n: number) => string> = {
  en: (n) => `(${n} more ${n === 1 ? 'item is' : 'items are'} done.)`,
  es: (n) => `(${n} ${n === 1 ? 'cosa más está lista' : 'cosas más están listas'}.)`,
};

/** Defensive scrub: a label never carries an id-like digit run, and stays short. */
function scrubLabel(value: string | undefined): string | undefined {
  if (!value) return value;
  return value.replace(/\d{5,}/g, '').replace(/\s{2,}/g, ' ').trim().slice(0, 60) || undefined;
}

function labelsOf(loop: AgendaLoop): Record<string, string | undefined> {
  const raw = { ...(loop.titleParams ?? {}), ...((loop.details.labels as Record<string, string> | undefined) ?? {}) };
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, scrubLabel(v)]));
}

function formatWhen(value: string | undefined, language: CareLoopLanguage, timeZone: string): string | undefined {
  if (!value) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T12:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return undefined;
  const locale = language === 'es' ? 'es-US' : 'en-US';
  return dateOnly
    ? d.toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
    : d.toLocaleString(locale, { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone });
}

/** "10:00 a.m.." → "10:00 a.m." when a formatted time ends the sentence. */
const tidy = (text: string) => text.replace(/\.\.$/, '.');

function block<T>(loop: AgendaLoop, key: string): T {
  return ((loop.details[key] as T | undefined) ?? {}) as T;
}

interface DoneLine {
  text: string;
  at: number;
}

/** A line for a loop that is closed (since the last contact) or at a booked milestone; null = nothing to tell. */
function doneLine(loop: AgendaLoop, opts: Required<Pick<AgendaOptions, 'language' | 'timeZone'>> & { since: Date | null }, now: Date): DoneLine | null {
  const titles = CARE_LOOP_KIND_SPECS[loop.kind].titles[opts.language];
  const params = labelsOf(loop);
  if (loop.status === 'closed_verified' || loop.status === 'closed_reported') {
    const at = loop.closedAt?.getTime() ?? 0;
    if (opts.since && at <= opts.since.getTime()) return null;
    const evidenceKey = loop.closure?.evidenceKey ?? '';
    if (loop.status === 'closed_verified' && PATIENT_WITNESSED.has(evidenceKey)) return null;
    if (loop.kind === 'followup_visit' || loop.kind === 'instructions_understood') return null;
    if (loop.kind === 'transport') params.when = formatWhen(block<{ pickupAt?: string }>(loop, 'ride').pickupAt, opts.language, opts.timeZone);
    const template = loop.status === 'closed_reported' ? titles.reported : titles.done;
    return { text: tidy(renderLoopTemplate(template, params, opts.language)), at };
  }
  if (!WORKABLE.includes(loop.status)) return null;
  // Open loops at a milestone the patient should hear about.
  if (loop.kind === 'followup_visit') {
    const visit = block<{ appointmentAt?: string; bookedAt?: string }>(loop, 'visit');
    if (!visit.appointmentAt || new Date(visit.appointmentAt).getTime() <= now.getTime()) return null;
    const bookedAt = visit.bookedAt ? new Date(visit.bookedAt).getTime() : 0;
    if (opts.since && bookedAt && bookedAt <= opts.since.getTime()) return null;
    return { text: tidy(renderLoopTemplate(titles.done, { ...params, when: formatWhen(visit.appointmentAt, opts.language, opts.timeZone) }, opts.language)), at: bookedAt };
  }
  if (loop.kind === 'prescription_fill' && block<{ status?: string }>(loop, 'fill').status === 'ready') {
    return { text: renderLoopTemplate(titles.done, params, opts.language), at: 0 };
  }
  if (loop.kind === 'dme_delivery') {
    const delivery = block<{ deliveryDate?: string; delivered?: boolean }>(loop, 'delivery');
    if (!delivery.deliveryDate || delivery.delivered) return null;
    // A delivery day already past is not news (the ladder asks whether it came).
    if (delivery.deliveryDate < now.toLocaleDateString('en-CA', { timeZone: opts.timeZone })) return null;
    return { text: tidy(renderLoopTemplate(titles.done, { ...params, when: formatWhen(delivery.deliveryDate, opts.language, opts.timeZone) }, opts.language)), at: 0 };
  }
  return null;
}

interface AskLine {
  text: string;
  urgent: boolean;
  askedAt: number;
}

function askLine(loop: AgendaLoop, language: CareLoopLanguage): AskLine | null {
  if (!WORKABLE.includes(loop.status)) return null;
  const spec = CARE_LOOP_KIND_SPECS[loop.kind];
  if (spec.verdict !== 'invert') return null;
  const ask = loop.details.ask as { key?: string; urgency?: string; askedAt?: string; answeredAt?: string } | null | undefined;
  if (!ask?.key || ask.answeredAt) return null;
  const template = ASK_OVERRIDES[ask.key]?.[language] ?? spec.titles[language].ask;
  if (!template) return null;
  return {
    text: renderLoopTemplate(template, labelsOf(loop), language),
    urgent: ask.urgency === 'within_24h',
    askedAt: ask.askedAt ? new Date(ask.askedAt).getTime() : 0,
  };
}

/** The agenda block; '' when there is nothing to tell or ask. */
export function buildLoopAgendaBlock(loops: AgendaLoop[], options: AgendaOptions, now: Date = new Date()): string {
  const language = options.language;
  const maxAsks = options.maxAsks ?? 2;
  const maxChars = options.maxChars ?? 600;
  const opts = { language, timeZone: options.timeZone ?? 'America/New_York', since: options.since ?? null };

  const done = loops
    .map((l) => doneLine(l, opts, now))
    .filter((l): l is DoneLine => l !== null)
    .sort((a, b) => b.at - a.at);
  const askLoops = loops
    .map((l) => ({ loop: l, ask: askLine(l, language) }))
    .filter((x): x is { loop: AgendaLoop; ask: AskLine } => x.ask !== null)
    .sort((a, b) => Number(b.ask.urgent) - Number(a.ask.urgent) || a.ask.askedAt - b.ask.askedAt);
  const asks = askLoops.slice(0, maxAsks).map((x) => x.ask.text);
  const askedIds = new Set(askLoops.slice(0, maxAsks).map((x) => x.loop.id));
  const milestoneIds = new Set(loops.filter((l) => WORKABLE.includes(l.status) && doneLine(l, opts, now)).map((l) => l.id));
  const inProgress = loops.filter((l) => WORKABLE.includes(l.status) && !askedIds.has(l.id) && !milestoneIds.has(l.id)).length;

  const render = (doneKept: string[], droppedDone: number, withProgress: boolean): string => {
    const sections: string[] = [];
    const doneLines = [...doneKept, ...(droppedDone > 0 ? [MORE_DONE_LINE[language](droppedDone)] : [])];
    if (doneLines.length) sections.push([HEADERS.done, ...doneLines.map((t) => `- ${t}`)].join('\n'));
    if (asks.length) sections.push([HEADERS.need, ...asks.map((t) => `- ${t}`)].join('\n'));
    if (withProgress && inProgress > 0) sections.push([HEADERS.progress, `- ${PROGRESS_LINE[language](inProgress)}`].join('\n'));
    return sections.join('\n');
  };

  // Keep every ask, then as many done lines as fit (newest first), then the progress line.
  let kept = done.map((d) => d.text);
  let text = render(kept, 0, true);
  if (text.length <= maxChars) return text;
  text = render(kept, 0, false);
  while (text.length > maxChars && kept.length > 0) {
    kept = kept.slice(0, -1);
    text = render(kept, done.length - kept.length, false);
  }
  if (text.length > maxChars) text = render([], 0, false);
  if (text.length > maxChars) text = text.slice(0, maxChars - 1).replace(/\s+\S*$/, '') + '…';
  return text;
}

const RECEIPT_COPY: Record<CareLoopLanguage, { open: (first: string | null) => string; more: (n: number) => string; close: string }> = {
  en: {
    open: (first) => `${first ? `Hi ${first}, it's` : "It's"} Heather. Here is what I took care of for you:`,
    more: (n) => `…and ${n} more.`,
    close: 'No need to reply. Reply STOP to opt out.',
  },
  es: {
    open: (first) => `${first ? `Hola ${first}, soy` : 'Soy'} Heather. Esto es lo que resolví por usted:`,
    more: (n) => `…y ${n} más.`,
    close: 'No necesita responder. Responda STOP para no recibir mensajes.',
  },
};

/**
 * The daily receipt (C6.3): only loops Heather closed on verified evidence
 * today, at most three lines. '' when there is nothing to report (the caller then sends nothing).
 */
export function renderPatientReceiptText(
  closedToday: AgendaLoop[],
  language: CareLoopLanguage,
  options: { firstName?: string | null; timeZone?: string } = {}
): string {
  const opts = { language, timeZone: options.timeZone ?? 'America/New_York', since: null };
  const lines = closedToday
    // Heather's own verified work only: not the patient's report, not a care-team close
    // (a pending result's clinician review is the designed step, so it is news).
    .filter((l) => l.status === 'closed_verified' && (l.closure?.verifiedBy !== 'care_team' || l.kind === 'pending_result'))
    .map((l) => doneLine(l, opts, new Date(0)))
    .filter((l): l is DoneLine => l !== null)
    .sort((a, b) => a.at - b.at)
    .map((l) => l.text);
  if (!lines.length) return '';
  const copy = RECEIPT_COPY[language];
  const first = options.firstName?.trim().split(/\s+/)[0] ?? null;
  const shown = lines.slice(0, 3).map((t) => `• ${t}`);
  if (lines.length > 3) shown.push(copy.more(lines.length - 3));
  return [copy.open(first), ...shown, copy.close].join('\n');
}
