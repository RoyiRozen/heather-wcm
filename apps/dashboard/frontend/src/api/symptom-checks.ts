/**
 * Symptom check chip client (FEATURE_SYMPTOM_CHECK, sibling Wave 6.3).
 *
 * Mirrors `apps/api/src/routes/symptom-checks.ts` and the view built in
 * `apps/api/src/lib/symptom-check/view.ts`. The server resolves org scope and
 * chooses every word on the chip; the endpoint 404s with the flag off, which
 * the chip reads as "hide".
 */
import { apiFetch } from '../api';

export type SymptomCheckChannel = 'call' | 'text' | 'web';

export interface OpenSymptomCheck {
  checkId: string;
  family: string;
  familyLabel: string;
  question: number;
  upTo: number;
  channel: SymptomCheckChannel;
  waitingOn: 'patient' | 'identity';
  startedAt: string;
  /** "Checking: chest pain, question 2 of up to 7" (server words). */
  label: string;
}

export type RecentSymptomCheckOutcome = 'noted' | 'same_day' | 'emergency' | 'no_answer' | 'undeliverable';

export interface RecentSymptomCheck {
  checkId: string;
  family: string;
  familyLabel: string;
  outcome: RecentSymptomCheckOutcome;
  /** "Noted, no alert", "Same-day alert sent", ... (server words). */
  label: string;
  alerted: boolean;
  channel: SymptomCheckChannel;
  at: string;
}

export interface PatientSymptomChecks {
  patientId: string;
  open: OpenSymptomCheck | null;
  recent: RecentSymptomCheck[];
}

export const getPatientSymptomChecks = (patientId: string) => apiFetch<PatientSymptomChecks>(`/api/symptom-checks/patients/${patientId}`);
