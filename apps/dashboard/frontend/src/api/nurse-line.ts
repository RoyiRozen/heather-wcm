/**
 * Nurse line client (FEATURE_NURSE_LIVE_CALLS). Mirrors apps/api/src/routes/nurse-line.ts.
 * The patient endpoint 404s with the feature off, which the card reads as "hide".
 */
import { apiFetch } from '../api';

export interface NurseLineLastCall {
  outcome: 'ringing' | 'nurse' | 'heather' | 'patient_left' | 'voicemail';
  at: string;
  nurseLast4: string | null;
  secondsOnHold: number | null;
}

export interface PatientNurseLine {
  enabled: boolean;
  on: boolean;
  orgHasNumbers: boolean;
  numberCount: number;
  holdSeconds: number;
  lastCall: NurseLineLastCall | null;
}

export interface NurseLineNumber {
  name: string;
  phone: string;
}

export function getNurseLineStatus(): Promise<{ enabled: boolean; holdSeconds: number }> {
  return apiFetch('/api/nurse-line/status');
}

export function getPatientNurseLine(patientId: string): Promise<PatientNurseLine> {
  return apiFetch(`/api/nurse-line/patients/${encodeURIComponent(patientId)}`);
}

export function setPatientNurseLine(patientId: string, on: boolean): Promise<{ success: boolean; on: boolean }> {
  return apiFetch(`/api/nurse-line/patients/${encodeURIComponent(patientId)}`, {
    method: 'PUT',
    body: JSON.stringify({ on }),
  });
}

export function getOrgNurseLine(orgId: string): Promise<{ enabled: boolean; numbers: NurseLineNumber[] }> {
  return apiFetch(`/api/nurse-line/orgs/${encodeURIComponent(orgId)}`);
}

export function setOrgNurseLine(orgId: string, numbers: NurseLineNumber[]): Promise<{ numbers: NurseLineNumber[] }> {
  return apiFetch(`/api/nurse-line/orgs/${encodeURIComponent(orgId)}`, {
    method: 'PUT',
    body: JSON.stringify({ numbers }),
  });
}

/** One plain line for the profile card. No em dashes. */
export function lastCallLine(last: NurseLineLastCall | null, now: Date = new Date()): string | null {
  if (!last) return null;
  const when = new Date(last.at);
  const sameDay = when.toDateString() === now.toDateString();
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const stamp = sameDay ? `today at ${time}` : `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
  switch (last.outcome) {
    case 'ringing':
      return 'On hold now, nurses are ringing.';
    case 'nurse': {
      const who = last.nurseLast4 ? ` (line ending ${last.nurseLast4})` : '';
      const wait = last.secondsOnHold != null ? ` after ${last.secondsOnHold} s on hold` : '';
      return `Last call ${stamp}: a nurse${who} took it${wait}.`;
    }
    case 'heather':
      return `Last call ${stamp}: no nurse was free, so Heather took it.`;
    case 'patient_left':
      return `Last call ${stamp}: the patient hung up while on hold.`;
    case 'voicemail':
      return `Last call ${stamp}: voicemail picked up.`;
    default:
      return null;
  }
}
