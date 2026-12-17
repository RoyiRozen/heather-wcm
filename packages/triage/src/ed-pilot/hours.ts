/**
 * ED active hours (ED pilot program 2026-10-16, PLAN 6.6.1, D8). Pure.
 *
 * Heather is active 9am to 9pm patient local time by default (per org setting
 * `ed_active_hours:<orgId>`, OWED O4). Outside the window, for ED patients and
 * behind ED_SAFETY_OPS: scheduled calls and texts wait for the next window start
 * (never skipped), an inbound text gets the fixed after-hours reply with no model
 * turn, and nobody is paged (the alert waits on the dashboard). Safety texts
 * (the post-emergency check, the symptom check's unresolved text) and the
 * RA-started in-ED session are never held by the hours.
 *
 * Reuses the patient-local clock helpers in packages/storage/src/lib/local-time.ts.
 */
import { addLocalDaysAtHour, DEFAULT_PATIENT_TIMEZONE, localDateTimeToDate, localParts } from '../../../storage/src/lib/local-time';
import { ED_ACTIVE_HOURS_DEFAULT } from './settings';

export interface EdActiveHours {
  /** 'HH:MM', patient local. */
  start: string;
  /** 'HH:MM', patient local; exclusive. */
  end: string;
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function minutesOf(hhmm: string): number {
  const m = hhmm.match(HHMM)!;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Parse `ed_active_hours:<orgId>` (JSON `{start,end}` or `"09:00-21:00"`). Anything invalid → the default. */
export function parseEdActiveHours(raw: string | null | undefined): EdActiveHours {
  const fallback = { ...ED_ACTIVE_HOURS_DEFAULT };
  const value = (raw ?? '').trim();
  if (!value) return fallback;
  let start: unknown;
  let end: unknown;
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value) as { start?: unknown; end?: unknown };
      start = parsed.start;
      end = parsed.end;
    } catch {
      return fallback;
    }
  } else {
    [start, end] = value.split('-').map((s) => s.trim());
  }
  if (typeof start !== 'string' || typeof end !== 'string' || !HHMM.test(start) || !HHMM.test(end)) return fallback;
  if (minutesOf(end) <= minutesOf(start)) return fallback;
  const pad = (s: string) => (s.length === 4 ? `0${s}` : s);
  return { start: pad(start), end: pad(end) };
}

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The patient's time zone from caseContext (`timeZone` or `timezone`, the same
 * fields patientTimeZone in ed-episode-loader.ts reads). Null when absent or
 * invalid; the caller then tries the call rubric, then America/New_York.
 */
export function edPatientTimeZoneFromCaseContext(caseContext: unknown): string | null {
  let ctx: unknown = caseContext;
  if (typeof ctx === 'string') {
    try {
      ctx = JSON.parse(ctx);
    } catch {
      return null;
    }
  }
  if (!ctx || typeof ctx !== 'object') return null;
  const record = ctx as Record<string, unknown>;
  for (const key of ['timeZone', 'timezone']) {
    if (isValidTimeZone(record[key])) return (record[key] as string).trim();
  }
  return null;
}

/** First valid zone in order (caseContext, call rubric), else America/New_York. */
export function pickEdTimeZone(...candidates: Array<string | null | undefined>): string {
  for (const c of candidates) if (isValidTimeZone(c)) return c.trim();
  return DEFAULT_PATIENT_TIMEZONE;
}

export function isWithinEdActiveHours(now: Date, timeZone: string, hours: EdActiveHours = ED_ACTIVE_HOURS_DEFAULT): boolean {
  const local = localParts(now, timeZone);
  const minute = local.hour * 60 + local.minute;
  return minute >= minutesOf(hours.start) && minute < minutesOf(hours.end);
}

/** The next window start at or after `now` (today when before the start, else tomorrow). */
export function nextEdWindowStart(now: Date, timeZone: string, hours: EdActiveHours = ED_ACTIVE_HOURS_DEFAULT): Date {
  const local = localParts(now, timeZone);
  const minute = local.hour * 60 + local.minute;
  const startMin = minutesOf(hours.start);
  const [h, m] = [Math.floor(startMin / 60), startMin % 60];
  if (minute < startMin) {
    return localDateTimeToDate({ ...local, hour: h, minute: m, second: 0 }, timeZone);
  }
  return addLocalDaysAtHour(now, 1, h, m, timeZone);
}

/** "9am to 9pm" for patient-facing copy. */
export function formatEdHoursForPatient(hours: EdActiveHours = ED_ACTIVE_HOURS_DEFAULT): string {
  const fmt = (hhmm: string) => {
    const total = minutesOf(hhmm);
    const h24 = Math.floor(total / 60);
    const min = total % 60;
    const suffix = h24 < 12 ? 'am' : 'pm';
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return min === 0 ? `${h12}${suffix}` : `${h12}:${String(min).padStart(2, '0')}${suffix}`;
  };
  return `${fmt(hours.start)} to ${fmt(hours.end)}`;
}

/**
 * L26: the hours, said once at the Day 0 close and in the first text. R1 final
 * L-09/N-07: in the patient's language (the Spanish line is the one the call
 * rules already say, standing-rules.ts edHoursLine).
 */
export function buildEdHoursLine(hours: EdActiveHours = ED_ACTIVE_HOURS_DEFAULT, lang: 'en' | 'es' = 'en'): string {
  if (lang === 'es') {
    return `Estoy disponible de ${formatEdHoursForPatient(hours).replace(' to ', ' a ')}. Fuera de ese horario, si pasa algo grave, llame al 911 o vaya a la sala de emergencias.`;
  }
  return `I'm available from ${formatEdHoursForPatient(hours)}. Outside those hours, if something serious happens, call 911 or go to the emergency department.`;
}

/** L20: the fixed reply to an inbound text outside the window (no model turn). Spanish has the same meaning (R1-19). */
export function buildEdAfterHoursReply(
  hours: EdActiveHours = ED_ACTIVE_HOURS_DEFAULT,
  afterHoursNumber?: string | null,
  lang: 'en' | 'es' = 'en'
): string {
  const given = afterHoursNumber?.trim() ? afterHoursNumber.trim() : null;
  if (lang === 'es') {
    const [from, to] = formatEdHoursForPatient(hours).split(' to ');
    const number = given ?? 'número que aparece en sus documentos de alta';
    return `Heather está disponible de ${from} a ${to}. Si está pasando algo grave, llame al 911 o vaya a la sala de emergencias. Para otras preguntas, llame al ${number}.`;
  }
  const number = given ?? 'the number on your discharge papers';
  return `Heather is available from ${formatEdHoursForPatient(hours)}. If something serious is happening, call 911 or go to the emergency department. For other questions, call ${number}.`;
}

/** After hours, a deterministic emergency (911-level) finding in the text gets this instead of L20. */
export const ED_AFTER_HOURS_EMERGENCY_REPLY =
  'Please call 911 now. What you describe needs emergency care right away. Do not drive yourself.';
const ED_AFTER_HOURS_EMERGENCY_REPLY_ES =
  'Por favor, llame al 911 ahora. Lo que describe necesita atención de emergencia de inmediato. No maneje usted.';

/** After hours, a warning sign on their list (YELLOW) gets the papers' action instead of L20. */
export const ED_AFTER_HOURS_WARNING_REPLY =
  'What you describe can be a warning sign. Please go back to the emergency department now. If it becomes severe, or you cannot get there safely, call 911.';
const ED_AFTER_HOURS_WARNING_REPLY_ES =
  'Lo que describe puede ser una señal de alarma. Por favor, regrese a la sala de emergencias ahora. Si se vuelve grave, o no puede llegar de forma segura, llame al 911.';

export function edAfterHoursEmergencyReply(lang: 'en' | 'es' = 'en'): string {
  return lang === 'es' ? ED_AFTER_HOURS_EMERGENCY_REPLY_ES : ED_AFTER_HOURS_EMERGENCY_REPLY;
}

export function edAfterHoursWarningReply(lang: 'en' | 'es' = 'en'): string {
  return lang === 'es' ? ED_AFTER_HOURS_WARNING_REPLY_ES : ED_AFTER_HOURS_WARNING_REPLY;
}

/**
 * Safety texts are never held by the hours (D9, sibling 2's unresolved text).
 * WS-E adds its unresolved-text purpose here.
 */
export const ED_POST_EMERGENCY_TEXT_PURPOSE = 'ed_post_emergency_check_sms';
/**
 * WS-E: the symptom check's unresolved text (sibling 2.4). Never the touchpoint
 * purpose `symptom_check`. The check's own row also routes a reply to an open
 * check past the after-hours reply (apps/api/src/lib/symptom-check/sms.ts).
 */
export const SYMPTOM_CHECK_UNRESOLVED_TEXT_PURPOSE = 'symptom_check_unresolved_sms';
export const ED_SAFETY_TEXT_PURPOSES: ReadonlySet<string> = new Set([ED_POST_EMERGENCY_TEXT_PURPOSE, SYMPTOM_CHECK_UNRESOLVED_TEXT_PURPOSE]);

/** The RA-started in-ED session (purpose / callVariant) runs at any hour (3.1). */
export const ED_IN_ED_SESSION_PURPOSE = 'ed_teachback_session';

/** Is this touchpoint exempt from the ED hours (in-ED session or a safety text)? */
export function isEdHoursExemptTouchpoint(input: { purpose?: string | null; callVariant?: string | null }): boolean {
  const purpose = (input.purpose ?? '').replace(/^manual_/, '');
  if (purpose === ED_IN_ED_SESSION_PURPOSE || input.callVariant === 'teach_back') return true;
  return ED_SAFETY_TEXT_PURPOSES.has(purpose);
}

/** A reply within this many minutes of a safety text takes the normal path, even after hours. */
export const ED_SAFETY_TEXT_REPLY_WINDOW_MINUTES = 60;
