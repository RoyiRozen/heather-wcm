/**
 * Patient summary: which conversations get a draft at all (pure). The send-time
 * gates (opt-out, no texts, consent, holds, the per-patient stop, the window)
 * are re-checked in apps/api/src/lib/patient-summary/send.ts when it sends.
 *
 * v1 skips (open questions 6 and 8 of the plan): Spanish, caregiver calls, the
 * in-ED session and intro, wound care, consumers.
 */
import { MIN_CALL_SECONDS, MIN_PATIENT_TURNS } from './settings';
import type { SkipReason } from './types';

/** Call variants whose patient is still with the ED team, or on a separate pathway. */
export const SKIPPED_CALL_VARIANTS: readonly string[] = ['teach_back', 'ed_intro', 'wound_care'];

export interface DraftEligibilityInput {
  patientTurns: number;
  /** null when unknown (no end time). */
  durationSeconds: number | null;
  contactedRole: string | null;
  language: string | null;
  callVariant: string | null;
  isConsumer: boolean;
  optedOut: boolean;
  hasPhone: boolean;
}

export function draftSkipReason(i: DraftEligibilityInput): SkipReason | null {
  if (i.patientTurns === 0) return 'no_patient_turns';
  if (i.patientTurns < MIN_PATIENT_TURNS) return 'too_short';
  if (i.durationSeconds !== null && i.durationSeconds < MIN_CALL_SECONDS) return 'too_short';
  if (i.contactedRole && i.contactedRole !== 'patient') return 'caregiver';
  const language = (i.language ?? 'en').trim().toLowerCase() || 'en';
  if (language !== 'en') return 'language';
  if (i.callVariant && SKIPPED_CALL_VARIANTS.includes(i.callVariant.trim().toLowerCase())) return 'lane';
  if (i.isConsumer) return 'consumer';
  if (i.optedOut) return 'opted_out';
  if (!i.hasPhone) return 'no_phone';
  return null;
}
