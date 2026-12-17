/**
 * Clinical coverage hours (pilot P0-8).
 *
 * The IRB protocol requires: escalations are reviewed within coverage hours;
 * after-hours contacts direct participants to urgent pathways and are queued
 * for next-business-day review. Priority 1 (emergency) pages regardless.
 *
 * Configuration (env, all optional):
 *   COVERAGE_HOURS   "08:00-20:00"        daily review window (24h clock)
 *   COVERAGE_DAYS    "0,1,2,3,4,5,6"      days of week covered (0=Sunday)
 *   COVERAGE_TZ      "America/New_York"   IANA timezone for the window
 *
 * Defaults cover 08:00–20:00 every day — matching CTP's 7-day clinician
 * access — so behavior only changes when an environment narrows it.
 */

const DEFAULT_WINDOW = '08:00-20:00';
const DEFAULT_TZ = 'America/New_York';

interface CoverageConfig {
  startMinutes: number;
  endMinutes: number;
  days: Set<number>;
  timeZone: string;
}

function parseWindow(raw: string): { startMinutes: number; endMinutes: number } | null {
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  if (start >= end || end > 24 * 60) return null;
  return { startMinutes: start, endMinutes: end };
}

export function getCoverageConfig(): CoverageConfig {
  const window = parseWindow(process.env.COVERAGE_HOURS ?? DEFAULT_WINDOW) ??
    (parseWindow(DEFAULT_WINDOW) as { startMinutes: number; endMinutes: number });

  const daysRaw = (process.env.COVERAGE_DAYS ?? '0,1,2,3,4,5,6')
    .split(',')
    .map((d) => Number(d.trim()))
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);

  return {
    startMinutes: window.startMinutes,
    endMinutes: window.endMinutes,
    days: new Set(daysRaw.length > 0 ? daysRaw : [0, 1, 2, 3, 4, 5, 6]),
    timeZone: process.env.COVERAGE_TZ ?? DEFAULT_TZ,
  };
}

/** Local wall-clock parts for `date` in the coverage timezone. */
function localParts(date: Date, timeZone: string): { minutes: number; day: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  // Intl can render midnight as "24"; normalize to 0.
  const hour = Number(get('hour')) % 24;
  return {
    minutes: hour * 60 + Number(get('minute')),
    day: dayNames.indexOf(get('weekday')),
  };
}

/** True when `date` falls inside the configured clinical coverage window. */
export function isWithinCoverageHours(date: Date = new Date()): boolean {
  const config = getCoverageConfig();
  const { minutes, day } = localParts(date, config.timeZone);
  if (!config.days.has(day)) return false;
  return minutes >= config.startMinutes && minutes < config.endMinutes;
}

/**
 * Prompt block injected when a session runs outside coverage hours, so Heather
 * sets correct expectations (protocol: after-hours contacts direct participants
 * to urgent pathways; non-urgent items are reviewed next business day).
 * Lives here (zero-dependency) so prompt builders can import it without cycles.
 */
export const AFTER_HOURS_PROMPT_NOTE = `=== AFTER-HOURS NOTE (active now) ===
This conversation is happening OUTSIDE the care team's normal review hours.
- For YELLOW findings: tell the patient the care team will review this first thing next business day — do NOT promise same-day outreach. Remind them: if things get worse tonight, call 9-1-1 for emergencies or their care team's urgent line.
- For RED findings: unchanged — direct the patient to 9-1-1 / ER now; the on-call clinician is still paged immediately.`;

/**
 * Day-0 in-ED session: the patient is in the emergency department, where the
 * treating team is there now, so "the care team will review this next business
 * day" and "if it gets worse tonight" do not fit anything happening right now.
 */
/**
 * At-home ED calls (Oct 15, 2026): Heather never promises that the care team
 * reviews, calls or follows up; the patient contacts their own doctor. "Their
 * care team's urgent line" named a number an ED patient does not have.
 */
export const AFTER_HOURS_PROMPT_NOTE_ED = `=== AFTER-HOURS NOTE (active now) ===
This conversation is happening OUTSIDE the care team's normal review hours.
- For YELLOW findings: do not say anyone will review it, call them, or reach out tonight. Tell them what THEY do: call their doctor's office (many have an after-hours line), and if it gets worse, come back to the emergency department, or call 9-1-1 for emergencies.
- For RED findings: unchanged. Direct the patient to 9-1-1 / ER now; the on-call clinician is still paged immediately.`;

/**
 * ED pilot program (WS-F, with WS-B's ED_WHERE_TO_GO): the at-home ED note when
 * the prompt carries the WHERE TO GO block. Its YELLOW sentence points there
 * instead of "call their doctor's office" (a sign on their warning list means
 * go back to the emergency department). Without the block the ED note above is
 * used, byte for byte.
 */
export const AFTER_HOURS_PROMPT_NOTE_ED_WHERE_TO_GO = `=== AFTER-HOURS NOTE (active now) ===
This conversation is happening OUTSIDE the care team's normal review hours.
- For YELLOW findings: do not say anyone will review it, call them, or reach out tonight. Tell them what THEY do, from WHERE TO GO: where that sign sends them (a sign on their warning list means go back to the emergency department now), and call 9-1-1 for emergencies.
- For RED findings: unchanged. Direct the patient to 9-1-1 / ER now; the on-call clinician is still paged immediately.`;

/** The at-home ED after-hours note: the WHERE TO GO form only when the prompt carries that block. */
export function afterHoursPromptNoteEd(options: { whereToGo?: boolean } = {}): string {
  return options.whereToGo ? AFTER_HOURS_PROMPT_NOTE_ED_WHERE_TO_GO : AFTER_HOURS_PROMPT_NOTE_ED;
}

export const AFTER_HOURS_PROMPT_NOTE_IN_ED = `=== AFTER-HOURS NOTE (active now) ===
This conversation is happening OUTSIDE the care team's normal review hours, but the patient is still in the emergency department, where their nurse and doctor are right there.
- For anything happening RIGHT NOW (RED or YELLOW): tell them to tell their nurse or doctor before they leave. The care team reviews the alert next business day; do not promise that anyone will call them tonight.`;
