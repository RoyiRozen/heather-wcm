/**
 * Contact-outcome log (CSV)
 * =========================
 * An append-only, human-readable record of when we tried to reach each patient
 * and what happened — so the reasoner can learn a patient's OWN best pickup time
 * (on top of the population benchmark), and so the data can be charted.
 *
 * One row per event:
 *   - 'attempt'    — a call was placed at a local time; outcome + reached.
 *   - 'preference' — a preferred call time was set (by patient or clinician).
 *   - 'response'   — the patient accepted/rejected a proposed time (captured
 *                    conversationally; populated once Heather's tool exists).
 *
 * Storage is a CSV file at CONTACT_LOG_PATH (default ./data/contact-timing-log.csv).
 * NOTE: a plain file is fine for local/pilot use and is intentionally simple per
 * request; on an ephemeral host (Vercel/Railway) it resets on redeploy, so point
 * CONTACT_LOG_PATH at a persistent volume, or mirror to a table, if you need it
 * to survive deploys.
 *
 * All parsing/aggregation is pure and file I/O is isolated, so the summary logic
 * is unit-testable without touching disk.
 */
import { createLogger } from '../../common/src/logger';

const logger = createLogger('contact-outcome-log');

export type ContactEventType = 'attempt' | 'preference' | 'response';

/** A call outcome, aligned with the retry ladder's vocabulary. */
export type ContactOutcome =
  | 'reached'
  | 'no_answer'
  | 'voicemail'
  | 'busy'
  | 'failed'
  | 'rejected'
  | '';

export interface ContactEvent {
  /** When the event happened (defaults to now). */
  at?: Date;
  patientId: string;
  event: ContactEventType;
  /** Local time the call was placed / the time proposed or preferred ("HH:MM"). */
  localTime?: string;
  /** Outcome for 'attempt' events. */
  outcome?: ContactOutcome;
  /** The patient's preferred time at the moment of the event, if known ("HH:MM"). */
  preferredTime?: string;
  /** Which factor decided the time (physician|patient|medication|benchmark). */
  factorApplied?: string;
  /** 'llm' | 'deterministic' for attempts driven by the reasoner. */
  source?: string;
  /** Free-text (e.g. "patient asked for evenings", who set the preference). */
  note?: string;
}

/** A parsed row (all string-ish fields plus derived day/hour). */
export interface ContactRow {
  timestamp: string;
  patientId: string;
  event: ContactEventType;
  dayOfWeek: number; // 0=Sun..6=Sat
  localTime: string;
  hour: number | null;
  minute: number | null;
  outcome: ContactOutcome;
  reached: boolean;
  preferredTime: string;
  matchedPreferred: boolean;
  factorApplied: string;
  source: string;
  note: string;
}

export const CSV_HEADER =
  'timestamp,patientId,event,dayOfWeek,localTime,hour,minute,outcome,reached,preferredTime,matchedPreferred,factorApplied,source,note';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function csvPath(): string {
  // Lazy require so browser/test bundles that never call disk fns don't pull fs.
  const path = require('path') as typeof import('path');
  return process.env.CONTACT_LOG_PATH || path.join(process.cwd(), 'data', 'contact-timing-log.csv');
}

function esc(v: string | number | boolean | undefined | null): string {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function parseHourMinute(localTime: string): { hour: number | null; minute: number | null } {
  const m = /^(\d{1,2}):(\d{2})$/.exec((localTime || '').trim());
  if (!m) return { hour: null, minute: null };
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** Build the CSV row string for an event (pure — no I/O). */
export function toCsvRow(event: ContactEvent): string {
  const at = event.at ?? new Date();
  const localTime = event.localTime ?? '';
  const preferredTime = event.preferredTime ?? '';
  const reached = event.outcome === 'reached';
  const matchedPreferred = !!localTime && !!preferredTime && localTime === preferredTime;
  const dayOfWeek = at.getDay();
  const { hour, minute } = parseHourMinute(localTime);
  return [
    at.toISOString(),
    esc(event.patientId),
    event.event,
    dayOfWeek,
    esc(localTime),
    hour ?? '',
    minute ?? '',
    esc(event.outcome ?? ''),
    reached,
    esc(preferredTime),
    matchedPreferred,
    esc(event.factorApplied ?? ''),
    esc(event.source ?? ''),
    esc(event.note ?? ''),
  ].join(',');
}

/** Minimal CSV line splitter that respects double-quoted fields. */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Parse full CSV text into rows (pure — no I/O). */
export function parseCsv(text: string): ContactRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
  if (!lines.length) return [];
  const start = lines[0].startsWith('timestamp,') ? 1 : 0;
  const rows: ContactRow[] = [];
  for (let i = start; i < lines.length; i++) {
    const c = splitCsvLine(lines[i]);
    if (c.length < 14) continue;
    rows.push({
      timestamp: c[0],
      patientId: c[1],
      event: (c[2] as ContactEventType) || 'attempt',
      dayOfWeek: Number(c[3]),
      localTime: c[4],
      hour: c[5] === '' ? null : Number(c[5]),
      minute: c[6] === '' ? null : Number(c[6]),
      outcome: (c[7] as ContactOutcome) || '',
      reached: c[8] === 'true',
      preferredTime: c[9],
      matchedPreferred: c[10] === 'true',
      factorApplied: c[11],
      source: c[12],
      note: c[13],
    });
  }
  return rows;
}

export interface PickupBucket {
  dayOfWeek: number;
  hour: number;
  attempts: number;
  reached: number;
  rate: number; // 0–1
}

/**
 * Aggregate a patient's 'attempt' rows into per-(day, hour) pickup rates. Pure —
 * feed it rows from readContactEvents. This is the table to chart and the signal
 * the reasoner infers from.
 */
export function summarizePickupByTime(rows: ContactRow[], patientId?: string): PickupBucket[] {
  const map = new Map<string, PickupBucket>();
  for (const r of rows) {
    if (r.event !== 'attempt' || r.hour === null) continue;
    if (patientId && r.patientId !== patientId) continue;
    const key = `${r.dayOfWeek}|${r.hour}`;
    const b = map.get(key) ?? { dayOfWeek: r.dayOfWeek, hour: r.hour, attempts: 0, reached: 0, rate: 0 };
    b.attempts++;
    if (r.reached) b.reached++;
    map.set(key, b);
  }
  const out = [...map.values()];
  for (const b of out) b.rate = b.attempts ? b.reached / b.attempts : 0;
  return out.sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.hour - b.hour);
}

/**
 * A compact, human-readable summary of a patient's observed pickup pattern, for
 * the reasoner's prompt. Returns null when there isn't enough data to be useful.
 */
export function describePickupHistory(rows: ContactRow[], patientId: string): string | null {
  const buckets = summarizePickupByTime(rows, patientId).filter((b) => b.attempts >= 1);
  if (buckets.length < 2) return null;
  const fmt = (b: PickupBucket) =>
    `${DAY_NAMES[b.dayOfWeek]} ${String(b.hour).padStart(2, '0')}:00 ${b.reached}/${b.attempts}`;
  const reached = buckets.filter((b) => b.reached > 0).sort((a, b) => b.rate - a.rate).slice(0, 4);
  const missed = buckets.filter((b) => b.reached === 0).slice(0, 3);
  const parts: string[] = [];
  if (reached.length) parts.push(`picked up: ${reached.map(fmt).join(', ')}`);
  if (missed.length) parts.push(`no answer: ${missed.map(fmt).join(', ')}`);
  return parts.length ? parts.join('; ') : null;
}

/* ── file I/O (isolated) ───────────────────────────────────────────────────── */

/** Append one event to the CSV, creating the file + header if needed. Best-effort. */
export async function appendContactEvent(event: ContactEvent): Promise<void> {
  try {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const file = csvPath();
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    let prefix = '';
    try {
      await fs.promises.access(file);
    } catch {
      prefix = CSV_HEADER + '\n';
    }
    await fs.promises.appendFile(file, prefix + toCsvRow(event) + '\n', 'utf8');
  } catch (error) {
    logger.warn('Failed to append contact event (non-fatal)', {
      patientId: event.patientId,
      error: (error as Error)?.message,
    });
  }
}

/** Read + parse the log, optionally filtered to one patient. */
export async function readContactEvents(patientId?: string): Promise<ContactRow[]> {
  try {
    const fs = require('fs') as typeof import('fs');
    const text = await fs.promises.readFile(csvPath(), 'utf8');
    const rows = parseCsv(text);
    return patientId ? rows.filter((r) => r.patientId === patientId) : rows;
  } catch {
    return [];
  }
}

/** Convenience: the patient's pickup-history summary string (reads disk). */
export async function getPickupHistory(patientId: string): Promise<string | null> {
  const rows = await readContactEvents(patientId);
  return describePickupHistory(rows, patientId);
}
