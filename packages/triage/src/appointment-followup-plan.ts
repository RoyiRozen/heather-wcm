/**
 * Appointment follow-up loop — the PURE half (FEATURE_APPOINTMENT_FOLLOWUP).
 *
 * When each step is due (patient-local wall clock) and what Heather says. No DB,
 * no clock, no network: everything takes `now` / the appointment as arguments so
 * the sweep, the simulation and the unit tests agree byte-for-byte.
 *
 * The state machine and every side effect live in ./appointment-followup.ts.
 */
import {
  addLocalDaysAtHour,
  clampToCallWindow,
  DEFAULT_CALL_WINDOW,
  localDayKey,
  localParts,
} from '../../storage/src/lib/local-time';

export interface FollowupConfig {
  /** Patient-local hour the day-before reminder becomes due. */
  dayBeforeHour: number;
  /** Patient-local hour the morning-of reminder becomes due. */
  morningOfHour: number;
  /** Never send the morning-of reminder closer than this to the appointment. */
  morningOfLeadMinutes: number;
  /** Texts only go out inside [start, end) patient-local. */
  sendWindowStartHour: number;
  sendWindowEndHour: number;
  /** "How did it go?" is due this long after the appointment starts. */
  attendanceDelayHours: number;
  /** No answer this long after the attendance text → a call (or the next check-in) asks. */
  attendanceCallDelayHours: number;
  /** No answer this long after the appointment → `unconfirmed`, handed to the care team. */
  confirmTimeoutHours: number;
  /** A booking closer than this gets no separate confirmation text — the reminder is the confirmation. */
  confirmationMinLeadHours: number;
  /** Two proactive texts are never closer together than this. */
  minGapBetweenTextsMinutes: number;
  /** How far ahead the sweep arms loops. */
  trackHorizonDays: number;
}

export const DEFAULT_FOLLOWUP_CONFIG: FollowupConfig = {
  dayBeforeHour: 10,
  morningOfHour: 8,
  morningOfLeadMinutes: 30,
  sendWindowStartHour: 8,
  sendWindowEndHour: 20,
  attendanceDelayHours: 3,
  attendanceCallDelayHours: 20,
  confirmTimeoutHours: 72,
  confirmationMinLeadHours: 36,
  minGapBetweenTextsMinutes: 180,
  trackHorizonDays: 21,
};

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= min && raw <= max ? raw : fallback;
}

/** Defaults with the documented env overrides applied (see .env.example). */
export function resolveFollowupConfig(): FollowupConfig {
  return {
    ...DEFAULT_FOLLOWUP_CONFIG,
    dayBeforeHour: envNumber('APPT_FOLLOWUP_DAY_BEFORE_HOUR', DEFAULT_FOLLOWUP_CONFIG.dayBeforeHour, 8, 19),
    attendanceDelayHours: envNumber(
      'APPT_FOLLOWUP_ATTENDANCE_DELAY_HOURS',
      DEFAULT_FOLLOWUP_CONFIG.attendanceDelayHours,
      1,
      48
    ),
    confirmTimeoutHours: envNumber(
      'APPT_FOLLOWUP_CONFIRM_TIMEOUT_HOURS',
      DEFAULT_FOLLOWUP_CONFIG.confirmTimeoutHours,
      24,
      240
    ),
  };
}

export interface StepWindow {
  /** The step may fire from here… */
  dueAt: Date;
  /** …until here. After this it is recorded as skipped, never sent late. */
  expiresAt: Date;
}

export interface FollowupPlan {
  /** null = the step does not exist for this appointment (e.g. an 8:15 AM visit has no morning-of text). */
  dayBefore: StepWindow;
  morningOf: StepWindow | null;
  attendanceCheck: StepWindow;
  attendanceCallAt: Date;
  timeoutAt: Date;
}

const HOUR_MS = 3_600_000;

export function planFollowup(
  appointmentAt: Date,
  timeZone: string,
  config: FollowupConfig = DEFAULT_FOLLOWUP_CONFIG
): FollowupPlan {
  const dayBefore: StepWindow = {
    dueAt: addLocalDaysAtHour(appointmentAt, -1, config.dayBeforeHour, 0, timeZone),
    expiresAt: addLocalDaysAtHour(appointmentAt, -1, config.sendWindowEndHour, 0, timeZone),
  };

  const morningDue = addLocalDaysAtHour(appointmentAt, 0, config.morningOfHour, 0, timeZone);
  const morningExpires = new Date(appointmentAt.getTime() - config.morningOfLeadMinutes * 60_000);
  const morningOf = morningExpires.getTime() > morningDue.getTime() ? { dueAt: morningDue, expiresAt: morningExpires } : null;

  const timeoutAt = new Date(appointmentAt.getTime() + config.confirmTimeoutHours * HOUR_MS);
  // An evening appointment is asked about the next morning, not at 10 PM.
  const attendanceDue = clampToCallWindow(new Date(appointmentAt.getTime() + config.attendanceDelayHours * HOUR_MS), {
    ...DEFAULT_CALL_WINDOW,
    timeZone,
  }).target;

  return {
    dayBefore,
    morningOf,
    attendanceCheck: { dueAt: attendanceDue, expiresAt: timeoutAt },
    attendanceCallAt: new Date(attendanceDue.getTime() + config.attendanceCallDelayHours * HOUR_MS),
    timeoutAt,
  };
}

/** Is `now` inside the hours a proactive text may go out, patient-local? */
export function insideSendWindow(now: Date, timeZone: string, config: FollowupConfig = DEFAULT_FOLLOWUP_CONFIG): boolean {
  const { hour } = localParts(now, timeZone);
  return hour >= config.sendWindowStartHour && hour < config.sendWindowEndHour;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const LABELS: Record<string, { en: string; es: string }> = {
  'home visit': { en: 'Home visit', es: 'Visita a domicilio' },
  'follow up visit': { en: 'Follow-up appointment', es: 'Cita de seguimiento' },
  'follow up': { en: 'Follow-up appointment', es: 'Cita de seguimiento' },
  lab: { en: 'Lab work', es: 'Análisis de laboratorio' },
  'lab work': { en: 'Lab work', es: 'Análisis de laboratorio' },
  specialist: { en: 'Specialist appointment', es: 'Cita con el especialista' },
  cardiology: { en: 'Cardiology appointment', es: 'Cita de cardiología' },
  imaging: { en: 'Imaging appointment', es: 'Cita de imágenes' },
  telehealth: { en: 'Video visit', es: 'Visita por video' },
};

function normalizeType(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
}

/** Display label stored on the loop row ("Follow-up appointment"). Unknown types are kept, capitalized. */
export function humanizeAppointmentLabel(appointmentType: string | null | undefined): string {
  const normalized = normalizeType(appointmentType);
  if (!normalized) return 'Appointment';
  return LABELS[normalized]?.en ?? normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/** The phrase used mid-sentence: "your follow-up appointment" / "su cita de seguimiento". */
function spokenLabel(label: string, language: 'en' | 'es'): string {
  if (language === 'en') return label.charAt(0).toLowerCase() + label.slice(1);
  const known = Object.values(LABELS).find((entry) => entry.en.toLowerCase() === label.toLowerCase());
  return (known?.es ?? 'cita').replace(/^./, (c) => c.toLowerCase());
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

export interface FollowupMessageInput {
  firstName: string | null | undefined;
  label: string;
  provider?: string | null;
  location?: string | null;
  appointmentAt: Date;
  timeZone: string;
  language: 'en' | 'es';
  /** Only the attendance check needs it: "today" vs "yesterday". */
  now?: Date;
}

export type FollowupMessageKind = 'confirmation' | 'day_before' | 'morning_of' | 'attendance_check';

function localeOf(language: 'en' | 'es'): string {
  return language === 'es' ? 'es-US' : 'en-US';
}

export function formatLocalTime(date: Date, timeZone: string, language: 'en' | 'es'): string {
  return date.toLocaleTimeString(localeOf(language), { timeZone, hour: 'numeric', minute: '2-digit' });
}

/** "Tuesday, Sep 23 at 2:30 PM" in the patient's zone. */
export function formatLocalWhen(date: Date, timeZone: string, language: 'en' | 'es'): string {
  const day = date.toLocaleDateString(localeOf(language), { timeZone, weekday: 'long', month: 'short', day: 'numeric' });
  return `${day} ${language === 'es' ? 'a las' : 'at'} ${formatLocalTime(date, timeZone, language)}`;
}

function firstNameOf(raw: string | null | undefined, language: 'en' | 'es'): string {
  // Spanish has no natural "Hi there" — an empty name just drops out of the greeting.
  return (raw ?? '').trim().split(/\s+/)[0] || (language === 'es' ? '' : 'there');
}

/**
 * The text Heather sends at each step. Plain, warm, one idea per message, and
 * each one leaves a door open ("text me back") so a reply lands in the normal
 * SMS conversation, where the follow-up context block tells her what she said.
 */
export function buildFollowupMessage(kind: FollowupMessageKind, input: FollowupMessageInput): string {
  const { language, timeZone, appointmentAt } = input;
  const first = firstNameOf(input.firstName, language);
  const what = spokenLabel(input.label, language);
  const time = formatLocalTime(appointmentAt, timeZone, language);
  const when = formatLocalWhen(appointmentAt, timeZone, language);
  const place = input.location?.trim();
  const who = input.provider?.trim();

  if (language === 'es') {
    const hola = first ? `Hola ${first}` : 'Hola';
    const con = who ? ` con ${who}` : '';
    const en = place ? ` en ${place}` : '';
    switch (kind) {
      case 'confirmation':
        return `${hola}, soy Heather 💙 Su ${what}${con} quedó para el ${when}${en}. Le escribiré el día antes y esa mañana para que no se le pase. Responda STOP para no recibir mensajes.`;
      case 'day_before':
        return `${hola}, soy Heather. Le recuerdo que su ${what}${con} es mañana a las ${time}${en}. ¿Ya tiene cómo llegar? Si algo se lo complica, respóndame y le aviso a su equipo de atención. Responda STOP para no recibir mensajes.`;
      case 'morning_of':
        return `¡Buenos días${first ? `, ${first}` : ''}! Hoy es su ${what}${con} a las ${time}${en}. Si puede, lleve su lista de medicamentos. Más tarde le escribo para saber cómo le fue. 💙`;
      case 'attendance_check': {
        const rel = relativeDay(appointmentAt, input.now ?? appointmentAt, timeZone, 'es');
        return `${hola}, soy Heather. ¿Cómo le fue ${rel} en su ${what}? ¿Pudo asistir? Respóndame cuando pueda — me gustaría saber.`;
      }
    }
  }

  const withWho = who ? ` with ${who}` : '';
  const at = place ? ` at ${place}` : '';
  switch (kind) {
    case 'confirmation':
      return `Hi ${first}, it's Heather 💙 Your ${what}${withWho} is on the calendar for ${when}${at}. I'll check in the day before and that morning so it doesn't sneak up on you. Reply STOP to opt out.`;
    case 'day_before':
      return `Hi ${first}, it's Heather. Just a heads-up that your ${what}${withWho} is tomorrow at ${time}${at}. Do you have a way to get there? If anything might get in the way, text me back and I'll let your care team know. Reply STOP to opt out.`;
    case 'morning_of':
      return `Good morning, ${first}! Today's the day — your ${what}${withWho} is at ${time}${at}. Bring your medication list if you can. I'll check in later to hear how it went. 💙`;
    case 'attendance_check': {
      const rel = relativeDay(appointmentAt, input.now ?? appointmentAt, timeZone, 'en');
      return `Hi ${first}, it's Heather. How did your ${what} go ${rel}? Were you able to make it? Text me back when you get a chance — I'd love to hear.`;
    }
  }
}

/** "today" / "yesterday", else the weekday — a held or delayed check must never say "yesterday" about Monday. */
function relativeDay(appointmentAt: Date, now: Date, timeZone: string, language: 'en' | 'es'): string {
  const apptDay = localDayKey(appointmentAt, timeZone);
  if (apptDay === localDayKey(now, timeZone)) return language === 'es' ? 'hoy' : 'today';
  if (apptDay === localDayKey(new Date(now.getTime() - 24 * HOUR_MS), timeZone)) return language === 'es' ? 'ayer' : 'yesterday';
  const weekday = appointmentAt.toLocaleDateString(localeOf(language), { timeZone, weekday: 'long' });
  return language === 'es' ? `el ${weekday}` : `on ${weekday}`;
}

/**
 * promptOverride for the attendance call — only placed when the text went
 * unanswered AND no check-in call is coming up that would ask anyway.
 */
export function buildAttendanceCallAgenda(input: {
  followupId: string;
  firstName: string | null | undefined;
  label: string;
  appointmentAt: Date;
  timeZone: string;
  language: 'en' | 'es';
}): string {
  const first = firstNameOf(input.firstName, input.language);
  const when = formatLocalWhen(input.appointmentAt, input.timeZone, 'en');
  return [
    `Purpose of this call: a short, warm check on how ${first}'s ${spokenLabel(input.label, 'en')} on ${when} went. [appointmentFollowupId=${input.followupId}]`,
    '- After identity is verified, ask whether they were able to make it.',
    '- If they DID: call record_followup_appointment_status with status="attended". Ask how it went and whether anything changed; do not give clinical advice.',
    '- If they did NOT: gently, without judgment, ask what got in the way; call record_followup_appointment_status with status="no_show" and the barrierReason/detail in their words. Tell them their care team will help set up a new time — do NOT book one yourself.',
    '- Keep it brief. Only continue into a regular check-in if they want to talk.',
  ].join('\n');
}

/** closedBy on a loop an admin's "Stop all outreach" ended (0123); the visit itself still stands. */
export const FOLLOWUP_CLOSED_BY_OUTREACH_STOP = 'outreach_stop';
