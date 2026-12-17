/**
 * Day-of appointment reminder SMS (FEATURE_APPOINTMENT_LOOP /
 * FEATURE_COORDINATOR_BOOKING, 2026-09-14).
 *
 * A once-daily job (mounted as a cron route, like /ctp-confirmations) that texts
 * each patient with an appointment TODAY a short reminder with the time. Because
 * it runs once a day there is no per-send dedup column to maintain; one patient
 * gets one reminder for their soonest appointment that day. Opt-out is respected.
 */
import { appointmentRepository } from '../../../../packages/storage/src/repositories/appointment-repository';
import { scheduledAppointmentRepository } from '../../../../packages/storage/src/repositories/scheduled-appointment-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { createLogger } from '../../../../packages/common/src/logger';
import { assertAutomatedContactAllowed } from '../../../../packages/storage/src/lib/outbound-dial-target';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('appointment-reminders');

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function humanTime(date: Date): string {
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function humanLabel(appointmentType: string | null | undefined): string {
  if (!appointmentType) return 'an appointment';
  const normalized = appointmentType.trim().toLowerCase().replace(/[_-]+/g, ' ');
  const known: Record<string, string> = {
    'home visit': 'a home visit',
    'follow up visit': 'a follow-up appointment',
    'follow up': 'a follow-up appointment',
    lab: 'lab work',
    'lab work': 'lab work',
    specialist: 'a specialist appointment',
    cardiology: 'a cardiology appointment',
    imaging: 'an imaging appointment',
    telehealth: 'a video visit',
  };
  return known[normalized] ?? `your ${normalized}`;
}

/**
 * Send day-of reminders. Runs only under a loop flag; best-effort per patient so
 * one failure never blocks the rest.
 */
export async function sendDayOfAppointmentReminders(opts?: {
  now?: Date;
}): Promise<{ sent: number; skipped: number; patients: number }> {
  if (!isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') && !isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')) {
    return { sent: 0, skipped: 0, patients: 0 };
  }
  // The appointment follow-up loop sends its own morning-of text (claimed per
  // appointment, patient-local, on the loop's timeline). Both on = two reminders.
  if (isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP')) {
    return { sent: 0, skipped: 0, patients: 0 };
  }
  const now = opts?.now ?? new Date();

  // Soonest appointment TODAY per patient, across both sources.
  const soonestByPatient = new Map<string, { date: Date; label: string }>();
  const consider = (patientId: string, date: Date, label: string) => {
    if (!isSameDay(date, now) || date.getTime() < now.getTime() - 60_000) return;
    const existing = soonestByPatient.get(patientId);
    if (!existing || date.getTime() < existing.date.getTime()) soonestByPatient.set(patientId, { date, label });
  };

  const clinic = await appointmentRepository.findScheduledForDate(now).catch((error) => {
    logger.error('Day-of reminders: failed to load clinic appointments', error);
    return [];
  });
  for (const a of clinic) consider(a.patientId, a.appointmentDate, humanLabel(a.appointmentType));

  const scheduled = await scheduledAppointmentRepository.findUpcoming(2).catch((error) => {
    logger.error('Day-of reminders: failed to load scheduled appointments', error);
    return [];
  });
  for (const s of scheduled) {
    if (s.confirmedDate) consider(s.patientId, s.confirmedDate, humanLabel(s.appointmentType));
  }

  let sent = 0;
  let skipped = 0;
  for (const [patientId, appt] of soonestByPatient) {
    const patient = await patientRepository.findById(patientId).catch(() => undefined);
    if (!patient?.phone || patient.optOutAt) {
      skipped += 1;
      continue;
    }
    const first = (patient.firstName ?? '').trim().split(' ')[0] || 'there';
    const body =
      `Hi ${first}, it's Heather 💙 A reminder that you have ${appt.label} today at ${humanTime(appt.date)}. ` +
      `If you can't make it, let your care team know. In an emergency call 911. Reply STOP to opt out.`;
    // Demo-org dial guard, counted with this job's existing `skipped` tally.
    const demoGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: patient.phone,
    });
    if (!demoGuard.allowed) {
      logger.warn('Day-of reminder blocked by the demo dial guard', {
        patientId,
        reason: demoGuard.reason,
      });
      skipped += 1;
      continue;
    }
    try {
      const sms = createSMSClient();
      await sms.sendSMSWithRetry({ to: patient.phone, body });
      sent += 1;
    } catch (error) {
      logger.error('Day-of reminder SMS failed', error, { patientId });
      skipped += 1;
    }
  }

  if (soonestByPatient.size > 0) logger.info('Day-of appointment reminders ran', { sent, skipped, patients: soonestByPatient.size });
  return { sent, skipped, patients: soonestByPatient.size };
}
