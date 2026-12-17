/**
 * QR discharge signup marker (/join).
 *
 * Someone scans the generic QR on the printed discharge handout and leaves a
 * first name + mobile number at /signup/quick. A new number becomes a
 * temporary PENDING `patients` row marked `caseContext.source ===
 * 'qr_discharge'` with `pending: true` and no protocol, until the care team
 * enrolls them. (The optional welcome call gets its own ad-hoc protocol.)
 */

import type { Patient } from '../schema';
import { parseCaseContext } from './consumer-patient';

export const QR_DISCHARGE_SOURCE = 'qr_discharge';

/** Where the QR was printed. Only the discharge handout exists today. */
export const QR_SIGNUP_ENTRY_POINTS = ['discharge'] as const;
export type QrSignupEntryPoint = (typeof QR_SIGNUP_ENTRY_POINTS)[number];

export interface QrSignupCaseContext {
  source: typeof QR_DISCHARGE_SOURCE;
  src: QrSignupEntryPoint;
  pending: true;
  registeredAt: string;
  [key: string]: unknown;
}

export function isQrSignupEntryPoint(value: unknown): value is QrSignupEntryPoint {
  return typeof value === 'string' && (QR_SIGNUP_ENTRY_POINTS as readonly string[]).includes(value);
}

export function isQrSignupPatient(
  patient: Pick<Patient, 'caseContext'> | null | undefined
): boolean {
  if (!patient) return false;
  return parseCaseContext(patient.caseContext)?.source === QR_DISCHARGE_SOURCE;
}

/** Build the caseContext JSON for a new QR signup. */
export function buildQrSignupCaseContext(input: {
  src: QrSignupEntryPoint;
  registeredAt?: Date;
}): string {
  const ctx: QrSignupCaseContext = {
    source: QR_DISCHARGE_SOURCE,
    src: input.src,
    pending: true,
    registeredAt: (input.registeredAt ?? new Date()).toISOString(),
  };
  return JSON.stringify(ctx);
}
