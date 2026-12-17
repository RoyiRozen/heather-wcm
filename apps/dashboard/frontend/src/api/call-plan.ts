/**
 * Papers-first call plan client (FEATURE_ED_CALL_PLAN, off by default).
 *
 * Mirrors `apps/api/src/routes/call-plan.ts`. With the switch off every route but
 * /status answers 404, which the enrollment page reads as "not on" and keeps the
 * condition picker and the mismatch warning exactly as they are.
 *
 * The frontend cannot import server files, so `CallPlanPreviewView` is copied by
 * hand from `apps/api/src/lib/call-plan/view.ts`.
 */
import { apiFetch } from '../api';

/** Copied from apps/api/src/lib/call-plan/view.ts. */
export interface CallPlanPreviewView {
  condition: { label: string; named: boolean; quote: string | null };
  medicines: Array<{ name: string; otherNames: string[]; kind: 'required' | 'as_needed'; howToTake: string | null }>;
  keySigns: string[];
  otherSignCount: number;
  action: string;
  followUpLines: string[];
  needsRaReview: boolean;
  droppedCount: number;
}

/** The papers' text as the enrollment form holds it. */
export interface CallPlanPreviewRequest {
  diagnosis?: string;
  narrative?: string;
  medicines?: string;
  warningSymptoms?: string;
  followUps?: string;
  patientPhone?: string;
}

const BASE = '/api/call-plan';

/** On only when the switch is on AND the org a new patient lands in is allowed. */
export const getCallPlanEnrollmentStatus = () => apiFetch<{ enabled?: boolean }>(`${BASE}/enrollment`);

/** One model call on the server, always validated; `plan: null` on any failure. */
export const previewCallPlan = (body: CallPlanPreviewRequest) =>
  apiFetch<{ plan: CallPlanPreviewView | null }>(`${BASE}/preview`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
