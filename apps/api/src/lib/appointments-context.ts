/**
 * Upcoming-appointments context for the voice prompt (FEATURE_APPOINTMENTS_CONTEXT).
 *
 * `appointments` is already the 5th CallTopic in the protocol order
 * (voice-stage-context.ts DEFAULT_TOPIC_ORDER) — the gap was never the protocol,
 * it was DATA. Until now the only appointment information Heather ever saw was
 * discharge-parsed `caseContext.followUpsStructured`: what the PDF said at
 * discharge time, not what is actually on the calendar. Nothing read the
 * `appointments` or `scheduled_appointments` tables.
 *
 * This module closes that gap. It merges three sources into one compact block:
 *   1. `appointments`            — clinic-entered appointments
 *   2. `scheduled_appointments`  — approved/confirmed, incl. CM-entered home
 *                                  visits (source 'cm_scheduled')
 *   3. `patient_protocols`       — upcoming `scheduled_visit` anchors, which is
 *                                  how CTP home visits already ride the protocol
 *
 * PHI: the block names providers and locations, so callers MUST render it in
 * the identity-gated bucket (ws/realtime.ts) — never before name+DOB verification.
 */

import { and, eq, gte, lte } from 'drizzle-orm';
import { db } from '../../../../packages/storage/src/db';
import { patientProtocols } from '../../../../packages/storage/src/schema';
import { appointmentRepository } from '../../../../packages/storage/src/repositories/appointment-repository';
import { scheduledAppointmentRepository } from '../../../../packages/storage/src/repositories/scheduled-appointment-repository';
import { appointmentStatusHistoryRepository } from '../../../../packages/storage/src/repositories/appointment-status-history-repository';
import { createLogger } from '../../../../packages/common/src/logger';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('appointments-context');

/** How far ahead to look. Beyond a month stops being useful on a check-in call. */
const HORIZON_DAYS = 30;

/** Cap so the block can never crowd out the rest of the prompt. */
const MAX_ITEMS = 5;

export interface UpcomingAppointment {
  /** When it happens. */
  date: Date;
  /** Free text: 'Cardiology follow-up', 'Home visit by your care manager'. */
  label: string;
  provider?: string | null;
  location?: string | null;
  /** Whether the patient has confirmed attendance. Unknown → false (say "unconfirmed"). */
  confirmed: boolean;
  source: 'appointment' | 'scheduled_appointment' | 'protocol_visit';
}

/** Human labels for the appointmentType free-text column. */
function humanizeType(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!normalized) return fallback;
  const known: Record<string, string> = {
    'home visit': 'Home visit by your care manager',
    'follow up': 'Follow-up appointment',
    lab: 'Lab work',
    specialist: 'Specialist appointment',
    imaging: 'Imaging appointment',
  };
  if (known[normalized]) return known[normalized];
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/**
 * Load every upcoming appointment for a patient from all three sources,
 * merged, de-duplicated by (day, label), soonest first, capped.
 *
 * Best-effort: a failure in any one source logs and yields an empty list from
 * that source rather than breaking context loading for the whole call.
 */
export async function loadUpcomingAppointments(
  patientId: string,
  now: Date = new Date()
): Promise<UpcomingAppointment[]> {
  const [clinic, scheduled, visits] = await Promise.all([
    appointmentRepository
      .findUpcomingForPatient(patientId, HORIZON_DAYS, now)
      .catch((error) => {
        logger.error('Failed to load appointments', error, { patientId });
        return [];
      }),
    scheduledAppointmentRepository
      .findUpcomingForPatient(patientId, HORIZON_DAYS, now)
      .catch((error) => {
        logger.error('Failed to load scheduled appointments', error, { patientId });
        return [];
      }),
    loadUpcomingProtocolVisits(patientId, now).catch((error) => {
      logger.error('Failed to load protocol visit anchors', error, { patientId });
      return [] as UpcomingAppointment[];
    }),
  ]);

  const merged: UpcomingAppointment[] = [
    ...clinic.map((a) => ({
      date: a.appointmentDate,
      label: humanizeType(a.appointmentType, 'Appointment'),
      provider: a.provider,
      location: a.location,
      // 'confirmed_by_ai' is the only value that means the patient said yes.
      confirmed: a.confirmationStatus === 'confirmed_by_ai' || a.status === 'confirmed',
      source: 'appointment' as const,
    })),
    ...scheduled
      .filter((s) => s.confirmedDate)
      .map((s) => ({
        date: s.confirmedDate as Date,
        label: humanizeType(s.appointmentType, 'Appointment'),
        provider: s.provider,
        location: s.location,
        confirmed: s.status === 'confirmed' || s.patientConfirmed === true,
        source: 'scheduled_appointment' as const,
      })),
    ...visits,
  ];

  // De-dupe: the same home visit can exist both as a scheduled_appointment and
  // as a protocol anchor. Same calendar day + same label = one appointment.
  const seen = new Set<string>();
  const deduped: UpcomingAppointment[] = [];
  for (const item of merged.sort((a, b) => a.date.getTime() - b.date.getTime())) {
    const key = `${item.date.toISOString().slice(0, 10)}|${item.label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  return deduped.slice(0, MAX_ITEMS);
}

/**
 * Upcoming `scheduled_visit` protocol anchors — how CTP home visits are already
 * represented (protocol-executor's checkCTPHomeVisitConfirmations reads the same
 * rows). Read directly rather than via a repository because no repository method
 * exposes anchors by patient + horizon.
 */
async function loadUpcomingProtocolVisits(
  patientId: string,
  now: Date
): Promise<UpcomingAppointment[]> {
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + HORIZON_DAYS);

  const rows = await db
    .select({ anchorDate: patientProtocols.anchorDate })
    .from(patientProtocols)
    .where(
      and(
        eq(patientProtocols.patientId, patientId),
        eq(patientProtocols.status, 'active'),
        eq(patientProtocols.anchorType, 'scheduled_visit'),
        gte(patientProtocols.anchorDate, now),
        lte(patientProtocols.anchorDate, horizon)
      )
    )
    .orderBy(patientProtocols.anchorDate);

  return rows
    .flatMap((r) => (r.anchorDate ? [r.anchorDate] : []))
    .map((anchorDate) => ({
      date: anchorDate,
      label: 'Home visit by your care manager',
      provider: null,
      location: null,
      // A protocol anchor is a planned visit; confirmation lives in the
      // interaction checklist, so never claim it is confirmed here.
      confirmed: false,
      source: 'protocol_visit' as const,
    }));
}

/**
 * Day-of attendance loop (FEATURE_APPOINTMENT_LOOP). How far back to look for a
 * just-passed appointment to ask "did you make it?" on the next call. Two days
 * catches an appointment earlier today or yesterday without dredging up old
 * visits on a call a week later.
 */
const ATTENDANCE_LOOKBACK_DAYS = 2;

/** A recently-passed appointment whose attendance has not been recorded yet. */
interface PassedAppointment {
  date: Date;
  label: string;
}

/**
 * The most recent appointment that has already passed within the lookback
 * window AND has no attendance observation (attended | no_show) recorded since
 * it happened. Returns undefined when there is nothing to ask about — nothing
 * recently passed, or attendance is already on file.
 *
 * Reuses the existing per-patient repository reads (no new queries) and matches
 * attendance loosely by time: any attended/no_show observation recorded at or
 * after the appointment date counts as "already asked", which is enough to stop
 * re-asking on every subsequent call.
 */
async function findPassedAppointmentNeedingAttendance(
  patientId: string,
  now: Date
): Promise<PassedAppointment | undefined> {
  const windowStart = new Date(now);
  windowStart.setDate(windowStart.getDate() - ATTENDANCE_LOOKBACK_DAYS);

  const [clinic, scheduled, history] = await Promise.all([
    appointmentRepository.findByPatientId(patientId).catch((error) => {
      logger.error('Failed to load appointments for attendance check', error, { patientId });
      return [];
    }),
    scheduledAppointmentRepository.findByPatientId(patientId).catch((error) => {
      logger.error('Failed to load scheduled appointments for attendance check', error, { patientId });
      return [];
    }),
    appointmentStatusHistoryRepository.listForPatient(patientId).catch((error) => {
      logger.error('Failed to load appointment status history', error, { patientId });
      return [];
    }),
  ]);

  const inWindow = (d: Date | null | undefined): d is Date =>
    !!d && d >= windowStart && d <= now;

  const passed: PassedAppointment[] = [];
  for (const a of clinic) {
    if (inWindow(a.appointmentDate) && a.status !== 'cancelled') {
      passed.push({ date: a.appointmentDate, label: humanizeType(a.appointmentType, 'Appointment') });
    }
  }
  for (const s of scheduled) {
    if (
      inWindow(s.confirmedDate) &&
      (s.status === 'approved' || s.status === 'confirmed' || s.status === 'completed')
    ) {
      passed.push({ date: s.confirmedDate as Date, label: humanizeType(s.appointmentType, 'Appointment') });
    }
  }
  if (passed.length === 0) return undefined;

  // Most recent first.
  passed.sort((a, b) => b.date.getTime() - a.date.getTime());
  const candidate = passed[0];

  const alreadyRecorded = history.some(
    (h) => (h.status === 'attended' || h.status === 'no_show') && h.recordedAt >= candidate.date
  );
  if (alreadyRecorded) return undefined;

  return candidate;
}

/**
 * The "did you make it?" nudge for a just-passed appointment. PHI-gated (names
 * the appointment); the caller places it in the identity-gated bucket alongside
 * the upcoming-appointments block. Returns undefined when nothing recently
 * passed or attendance is already recorded.
 */
export async function loadAppointmentAttendanceNudge(
  patientId: string,
  language: 'en' | 'es' = 'en',
  now: Date = new Date()
): Promise<string | undefined> {
  const appt = await findPassedAppointmentNeedingAttendance(patientId, now);
  if (!appt) return undefined;

  const when = formatWhen(appt.date, language);
  if (language === 'es') {
    return [
      '=== ASISTENCIA A LA CITA (preguntar en algún momento de la llamada) ===',
      `El/la paciente tenía esta cita hace poco: ${appt.label} — ${when}.`,
      '- Pregunte con calidez si pudo asistir.',
      '  - Si SÍ fue: registre record_followup_appointment_status con status="attended".',
      '  - Si NO fue: pregunte con amabilidad y sin juzgar por qué, y registre status="no_show" con barrierReason (o el detalle en sus palabras). El equipo de atención lo verá — no agende una nueva cita usted.',
    ].join('\n');
  }
  return [
    '=== APPOINTMENT ATTENDANCE (ask at some point on this call) ===',
    `The patient had this appointment recently: ${appt.label} — ${when}.`,
    '- Warmly ask whether they were able to make it.',
    '  - If they DID: record record_followup_appointment_status with status="attended".',
    '  - If they did NOT: gently, without judgment, ask why, and record status="no_show" with barrierReason (or the reason in their words in detail). The care team will see it — do not book a new one yourself.',
  ].join('\n');
}

/**
 * WHERE in an HF voice check-in the appointment ask belongs. Opt-in
 * (`placeAfterFluids`) because the same blocks render on chat/SMS, which has no
 * call order, and on ED calls, which ask about follow-ups FIRST. Without it the
 * block only said WHAT to ask, and the ask drifted to after the goodbye.
 */
const APPOINTMENT_PLACEMENT_LINE = {
  en: 'When: right after fluids and salt, as the last check-in topic — BEFORE you invite other questions, summarize, or say goodbye. Never after the farewell.',
  es: 'Cuándo: justo después de líquidos y sal, como último tema del chequeo — ANTES de invitar otras preguntas, resumir o despedirse. Nunca después de la despedida.',
} as const;

/** "Tue Aug 12, 2:30 PM" — no year; these are all within a month. */
function formatWhen(date: Date, language: 'en' | 'es'): string {
  const locale = language === 'es' ? 'es-US' : 'en-US';
  return date.toLocaleString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * The follow-up appointment loop (FEATURE_APPOINTMENT_LOOP), rendered when
 * NOTHING is on the team's calendar. The upcoming-appointments block above is
 * silent in that case (an empty section only invites Heather to invent one), so
 * the loop needs its own nudge: ask whether a follow-up is scheduled and record
 * the status. A needs_booking / barrier observation raises a care-team task
 * (appointment-status-tool.ts) — Heather never books it herself.
 */
function formatNoAppointmentLoopBlock(language: 'en' | 'es', afterFluids = false): string {
  if (language === 'es') {
    return [
      '=== CITA DE SEGUIMIENTO (nada en el calendario del equipo todavía) ===',
      'No hay ninguna cita de seguimiento próxima registrada para este/a paciente.',
      ...(afterFluids ? [APPOINTMENT_PLACEMENT_LINE.es] : []),
      '- Pregunte si ya tiene una cita de seguimiento agendada con su médico.',
      '  - Si SÍ la tiene: regístrela con record_followup_appointment_status (status="booked") e incluya el detalle (con quién / cuándo) para que llegue al equipo.',
      '  - Si NO la tiene, o hay algo que lo impide: use record_followup_appointment_status con status="needs_booking" (o "barrier" + el motivo). Dígale que su equipo de atención le agendará la cita y le confirmará la hora — NO diga que ya está agendada y NO le pida que llame a agendarla por su cuenta.',
    ].join('\n');
  }
  return [
    "=== FOLLOW-UP APPOINTMENT (nothing on the team's calendar yet) ===",
    'There is no upcoming follow-up appointment on file for this patient.',
    ...(afterFluids ? [APPOINTMENT_PLACEMENT_LINE.en] : []),
    '- Ask whether they already have a follow-up visit scheduled with their doctor.',
    '  - If they DO: record it with record_followup_appointment_status (status="booked") and include the detail (who / when) so it reaches the care team.',
    '  - If they do NOT, or something is in the way: use record_followup_appointment_status with status="needs_booking" (or "barrier" + the reason). Tell them their care team will set the appointment up and confirm the time with them — do NOT say it is already booked and do NOT tell them to call and book it themselves.',
  ].join('\n');
}

/**
 * Coordinator booking probe (FEATURE_COORDINATOR_BOOKING), rendered when nothing
 * is scheduled. Heather probes the patient for their availability across the
 * next two weeks and records it with record_appointment_availability; after the
 * call the coordinator is dialed to book it. Supersedes the plain
 * "care team will set it up" nudge because here the loop is actually driven.
 */
function formatCoordinatorProbeBlock(language: 'en' | 'es', afterFluids = false): string {
  if (language === 'es') {
    return [
      '=== CITA DE SEGUIMIENTO (nada agendado — recoge su disponibilidad) ===',
      'Este/a paciente debería tener una cita de seguimiento en los próximos 14 días y no hay ninguna agendada. Toma la iniciativa y recoge sus horarios disponibles, en vez de dejarlo para el equipo o pedirle que la agende por su cuenta — para que el/la coordinador/a llame y la reserve.',
      ...(afterFluids ? [APPOINTMENT_PLACEMENT_LINE.es] : []),
      '- Dígalo con calidez: "Debería tener una cita de seguimiento en las próximas dos semanas y no veo ninguna agendada todavía."',
      '- Pregunte cómo se ven esta semana y la próxima: qué días, y si le suele servir la mañana, la tarde o la noche.',
      '- Registre lo que diga con record_appointment_availability (en sus palabras) — eso captura los horarios, en vez de solo marcarlo para el equipo.',
      '- Luego dígale que su coordinador/a llamará para reservarla y le enviará un mensaje de texto con el día y la hora. No prometa una hora específica ni diga que ya está reservada.',
    ].join('\n');
  }
  return [
    '=== FOLLOW-UP APPOINTMENT (nothing scheduled — collect their availability) ===',
    'This patient is due for a follow-up visit in the next 14 days and none is on the calendar. Take the lead and gather their available times yourself, rather than leaving it for the care team or asking them to book it — so the coordinator can call and book it for them.',
    ...(afterFluids ? [APPOINTMENT_PLACEMENT_LINE.en] : []),
    '- Say it warmly: "You\'re due for a follow-up in the next couple of weeks, and I don\'t see one on the calendar yet."',
    '- Ask what this week and next week look like for them: which days, and whether mornings, afternoons, or evenings tend to work best.',
    '- Record what they say with record_appointment_availability (in their words) — that captures the times, rather than just flagging it for the team.',
    '- Then let them know their coordinator will call to book it and text them the day and time. Do not promise a specific time or say it is already booked.',
  ].join('\n');
}

/**
 * Render the prompt block. Returns undefined when there is nothing upcoming AND
 * neither loop is on — an empty section would only invite Heather to invent one.
 * With the coordinator-booking loop on and nothing scheduled, returns the
 * availability probe; otherwise with the plain loop on, the elicit-and-record
 * nudge (see formatNoAppointmentLoopBlock).
 *
 * PHI-gated: names providers/locations. Caller places it in the identity-gated
 * bucket.
 */
export function formatUpcomingAppointmentsBlock(
  items: UpcomingAppointment[],
  language: 'en' | 'es' = 'en',
  options: {
    appointmentLoop?: boolean;
    coordinatorBooking?: boolean;
    placeAfterFluids?: boolean;
    /** FEATURE_APPOINTMENT_FOLLOWUP: the spoken countdown only — never the "nothing booked yet" probes. */
    countdownReminder?: boolean;
  } = {},
  now: Date = new Date()
): string | undefined {
  if (items.length === 0) {
    if (options.coordinatorBooking) return formatCoordinatorProbeBlock(language, options.placeAfterFluids);
    return options.appointmentLoop
      ? formatNoAppointmentLoopBlock(language, options.placeAfterFluids)
      : undefined;
  }

  const lines = items.map((item) => {
    const parts = [`${item.label}: ${formatWhen(item.date, language)}`];
    if (item.provider) parts.push(language === 'es' ? `con ${item.provider}` : `with ${item.provider}`);
    if (item.location) parts.push(language === 'es' ? `en ${item.location}` : `at ${item.location}`);
    const status = item.confirmed
      ? language === 'es' ? '(confirmada)' : '(confirmed)'
      : language === 'es' ? '(sin confirmar)' : '(unconfirmed)';
    return `- ${parts.join(' ')} ${status}`;
  });

  // Countdown reminder for the soonest appointment (items are soonest-first).
  // Only under the loop flags, so the plain FEATURE_APPOINTMENTS_CONTEXT block
  // stays byte-for-byte as before.
  const countdownLine =
    options.appointmentLoop || options.coordinatorBooking || options.countdownReminder
      ? formatCountdownReminderLine(items[0], language, now)
      : undefined;

  if (language === 'es') {
    return [
      '=== PRÓXIMAS CITAS (del calendario del equipo, no del alta) ===',
      ...lines,
      'Reglas: puedes mencionar y confirmar estas citas. Si el paciente pide cambiar una, regístralo con la herramienta correspondiente.',
      'Pregunta por UNA sola cita por turno. NUNCA inventes una cita que no esté en esta lista.',
      ...(options.placeAfterFluids ? [APPOINTMENT_PLACEMENT_LINE.es] : []),
      ...(countdownLine ? [countdownLine] : []),
    ].join('\n');
  }

  return [
    "=== UPCOMING APPOINTMENTS (from the care team's calendar, not the discharge paperwork) ===",
    ...lines,
    'Rules: you may reference these and confirm attendance. If the patient asks to reschedule, capture it with the appointment tool.',
    'Ask about ONE appointment per turn. NEVER invent an appointment that is not on this list.',
    ...(options.placeAfterFluids ? [APPOINTMENT_PLACEMENT_LINE.en] : []),
    ...(countdownLine ? [countdownLine] : []),
  ].join('\n');
}

/**
 * The voice appointments-block options for each lane (P0-4 step 4, Sept 28).
 * One helper for both realtime.ts enrichment paths so they cannot drift.
 *
 * - HF: exactly the flags as before (appointment loop nudge, coordinator
 *   availability probe, countdown), placed right after fluids and salt.
 * - ED at-home call: a plain list of REAL upcoming appointments only. No
 *   availability probe ("due for a follow-up in the next couple of weeks",
 *   "what this week and next week look like"), no "nothing booked yet" nudge,
 *   no countdown — the ED protocol asks about the follow-up in its own stage,
 *   and the patient's paperwork (e.g. "see your doctor today") sets the timing.
 * - In-ED teach-back session: null — leave the block out entirely (elicit the
 *   plan, never book).
 */
export function voiceAppointmentsBlockOptions(lane: {
  protocol: 'hf' | 'ed_discharge';
  edTeachBackSession?: boolean;
}): {
  appointmentLoop: boolean;
  countdownReminder: boolean;
  coordinatorBooking: boolean;
  placeAfterFluids: boolean;
} | null {
  if (lane.protocol === 'ed_discharge') {
    if (lane.edTeachBackSession) return null;
    return { appointmentLoop: false, countdownReminder: false, coordinatorBooking: false, placeAfterFluids: false };
  }
  return {
    appointmentLoop: isFeatureEnabled('FEATURE_APPOINTMENT_LOOP'),
    countdownReminder: isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP'),
    coordinatorBooking: isFeatureEnabled('FEATURE_COORDINATOR_BOOKING'),
    // HF check-in order: the ask goes right after fluids/salt.
    placeAfterFluids: true,
  };
}

/** Whole days from `now` to `date` (0 = today, 1 = tomorrow). Never negative. */
export function daysUntil(date: Date, now: Date): number {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.max(0, Math.round((startOfDay(date) - startOfDay(now)) / 86_400_000));
}

/** "Near wrap-up, remind them their X is in N days …" for the soonest appointment. */
function formatCountdownReminderLine(soonest: UpcomingAppointment, language: 'en' | 'es', now: Date): string {
  const n = daysUntil(soonest.date, now);
  if (language === 'es') {
    const rel = n === 0 ? 'hoy' : n === 1 ? 'mañana' : `en ${n} días`;
    return `Al final de la llamada, recuérdele con calidez que su ${soonest.label} es ${rel} (${formatWhen(soonest.date, language)}).`;
  }
  const rel = n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
  return `Near the end of the call, warmly remind them their ${soonest.label} is ${rel} (${formatWhen(soonest.date, language)}).`;
}
