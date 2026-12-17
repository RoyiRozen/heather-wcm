/**
 * What a finished third-party call means for its care loop (close the loop,
 * C5.3). Pure. The coordinator-call outcome handler applies the result through
 * the one writer (updateLoopDetails + applyLoopEvidence) — never directly.
 *
 * Only the structured findings of report_call_outcome are read (a status enum,
 * a boolean, a YYYY-MM-DD date). The counterpart's own words never reach the
 * loop or the ledger: they are unbounded third-party text.
 */
import type { CareLoopKind, CoordinatorCallKind } from '../../storage/src/schema';

export interface CallFindings {
  reached?: string;
  booked?: { when?: string; iso?: string } | null;
  prescriptionStatus?: 'ready' | 'picked_up' | 'not_received' | 'barrier' | 'unknown';
  barrier?: string;
  referralReceived?: boolean;
  patientAttended?: boolean;
  deliveryDate?: string;
  delivered?: boolean;
  agencyAccepted?: boolean;
  startOfCareDate?: string;
  firstVisitHappened?: boolean;
  recordsReceived?: boolean;
}

export interface LoopCallUpdate {
  /** Merged into care_loops.details. */
  patch?: Record<string, unknown>;
  /** third_party_call evidence; `closes` when the ladder's closing condition is met. */
  evidence?: { key: string; closes: boolean };
  /** followup_visit attendance the requirement should record. */
  requirementAttendance?: 'attended' | 'missed';
  /** Templated ledger sentence (no names, no counterpart words). */
  summary: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function date(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().slice(0, 10);
  return DATE.test(trimmed) ? trimmed : undefined;
}

/** Pure: the loop update for one call outcome. `purpose` is what the call was placed for. */
export function loopUpdateFromCallOutcome(input: {
  loopKind: CareLoopKind;
  callKind: CoordinatorCallKind;
  purpose: string | null;
  findings: CallFindings;
  /** When the call outcome arrived (stamped on a booked ride). */
  at: Date;
}): LoopCallUpdate | null {
  const f = input.findings;
  if (f.reached && f.reached !== 'human') return null;

  switch (input.loopKind) {
    case 'prescription_fill': {
      if (f.prescriptionStatus === 'picked_up') {
        return { patch: { fill: { status: 'picked_up' } }, evidence: { key: 'pharmacy_confirmed_pickup', closes: true }, summary: 'Called the pharmacy: the new medicine was picked up.' };
      }
      if (f.prescriptionStatus === 'ready') return { patch: { fill: { status: 'ready' } }, summary: 'Called the pharmacy: the new medicine is ready to pick up.' };
      if (f.prescriptionStatus === 'barrier') {
        return { patch: { fill: { status: 'barrier', barrierKey: (f.barrier ?? 'other').slice(0, 60) } }, summary: 'Called the pharmacy: something is blocking the new medicine.' };
      }
      if (f.prescriptionStatus === 'not_received') return { patch: { fill: { status: 'not_received' } }, summary: 'Called the pharmacy: they have not received the prescription.' };
      return { summary: 'Called the pharmacy; the status of the new medicine was not confirmed.' };
    }
    case 'referral_received': {
      if (f.referralReceived === true || f.booked?.when) {
        return { patch: { referral: { received: true } }, evidence: { key: 'office_confirmed_referral', closes: true }, summary: 'Called the office: they have the referral.' };
      }
      if (f.referralReceived === false) return { patch: { referral: { received: false } }, summary: 'Called the office: they do not have the referral yet.' };
      return { summary: 'Called the office; the referral was not confirmed.' };
    }
    case 'followup_visit': {
      if (input.purpose === 'attendance') {
        if (f.patientAttended === true) {
          return { evidence: { key: 'clinic_confirmed_attendance', closes: true }, requirementAttendance: 'attended', summary: 'Called the office: the visit happened.' };
        }
        if (f.patientAttended === false) return { requirementAttendance: 'missed', summary: 'Called the office: the visit did not happen.' };
      }
      return null; // booking outcomes run through the existing booking path
    }
    case 'dme_delivery': {
      if (f.delivered === true) {
        return { patch: { delivery: { delivered: true, ...(date(f.deliveryDate) ? { deliveryDate: date(f.deliveryDate) } : {}) } }, evidence: { key: 'supplier_confirmed_delivery', closes: true }, summary: 'Called the supplier: the equipment was delivered.' };
      }
      if (date(f.deliveryDate)) return { patch: { delivery: { deliveryDate: date(f.deliveryDate) } }, summary: 'Called the supplier: the delivery date is set.' };
      return { summary: 'Called the supplier; no delivery date yet.' };
    }
    case 'home_health_start': {
      if (f.firstVisitHappened === true) {
        return { patch: { homeHealth: { visitHappened: true, accepted: true } }, evidence: { key: 'agency_confirmed_start_of_care', closes: true }, summary: 'Called the home health agency: the first visit happened.' };
      }
      if (f.agencyAccepted === false) return { patch: { homeHealth: { accepted: false } }, summary: 'Called the home health agency: they did not accept the referral.' };
      const soc = date(f.startOfCareDate);
      if (f.agencyAccepted === true || soc) {
        return { patch: { homeHealth: { accepted: true, ...(soc ? { startOfCareDate: soc } : {}) } }, summary: 'Called the home health agency: the start of care is set.' };
      }
      return { summary: 'Called the home health agency; nothing was confirmed.' };
    }
    case 'records_to_pcp': {
      if (f.recordsReceived === true) {
        return { patch: { records: { received: true } }, evidence: { key: 'pcp_office_has_summary', closes: true }, summary: "Called the doctor's office: they have the hospital summary." };
      }
      if (f.recordsReceived === false) return { patch: { records: { received: false } }, summary: "Called the doctor's office: they do not have the hospital summary yet." };
      return { summary: "Called the doctor's office; the summary was not confirmed." };
    }
    case 'transport': {
      if (f.booked?.when) {
        const iso = f.booked.iso && !Number.isNaN(Date.parse(f.booked.iso)) ? new Date(f.booked.iso).toISOString() : undefined;
        return { patch: { ride: { ...(iso ? { pickupAt: iso } : {}), bookedAt: input.at.toISOString() } }, evidence: { key: 'ride_line_booked', closes: true }, summary: 'Called the ride line: the ride is booked.' };
      }
      return { summary: 'Called the ride line; no ride was booked on this call.' };
    }
    default:
      return null;
  }
}
