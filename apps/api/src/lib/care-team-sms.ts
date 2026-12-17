/**
 * Care-team day-1 texts, shared by the protocol preset seed and live sends.
 * Pure constants, no imports, so the seed script and the API can both use
 * them without pulling in a client.
 *
 * - ED_PILOT_DAY1_SMS: the Day 1 check-in SMS both WCM ED study arms and the
 *   generic transitions lane send (scripts/seed-protocol-presets.ts). Pinned
 *   byte-for-byte by the preset snapshot fixtures; do not edit.
 * - DISCHARGE_DAY1_SMS: its sibling for QR discharge sign-ups (/signup/quick),
 *   sent by /api/join right before the 5-minute Heather call.
 */

/** Day 1 check-in SMS, shared by both arms and the generic transitions lane. */
export const ED_PILOT_DAY1_SMS =
  "Hi, this is your care team following up after your emergency department visit. How are you feeling today? Reply any time with questions — and if anything is getting worse, please call us now.";

/** QR discharge sign-up heads-up; Heather's call follows ~5 minutes later. */
export const DISCHARGE_DAY1_SMS =
  'Hi, this is your care team following up after your hospital stay. Heather will call you in 5 min to schedule your follow-up appointment';

export const DISCHARGE_DAY1_SMS_ES =
  'Hola, somos tu equipo de cuidado y te escribimos después de tu estancia en el hospital. Heather te llamará en 5 min para programar tu cita de seguimiento';

export function dischargeDay1Sms(language: 'en' | 'es' = 'en'): string {
  return language === 'es' ? DISCHARGE_DAY1_SMS_ES : DISCHARGE_DAY1_SMS;
}
