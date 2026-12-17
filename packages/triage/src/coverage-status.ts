/**
 * Coverage status for deterministic follow-up routing.
 *
 * Patient-reported coverage can confirm a registration record, fill a missing
 * record, or reveal a conflict that a human must reconcile. This module keeps
 * that decision pure and conservative: unresolved and conflicting inputs never
 * silently become an uninsured (or otherwise routable) payer class.
 */

export type RoutingPayerClass =
  | 'commercial'
  | 'medicare'
  | 'medicaid'
  | 'uninsured'
  | 'unknown';

export type CoverageConfidence =
  | 'record_confirmed'
  | 'record_only'
  | 'patient_only'
  | 'conflict'
  | 'unknown';

/** Normalize record and patient free text into the routing vocabulary. */
export function normalizePayerClass(raw: string | null | undefined): RoutingPayerClass {
  const normalized = raw
    ?.trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (!normalized || ['unknown', 'unsure', 'not sure', 'n/a'].includes(normalized)) {
    return 'unknown';
  }

  const mentionsMedicare = /\bmedicare\b/.test(normalized);
  const mentionsMedicaid = /\bmedicaid\b/.test(normalized);
  if (mentionsMedicare && mentionsMedicaid) return 'unknown';
  if (mentionsMedicaid) return 'medicaid';
  if (mentionsMedicare) return 'medicare';

  if (
    /\bcommercial\b/.test(normalized) ||
    /\bprivate(?: insurance| plan| coverage)?\b/.test(normalized) ||
    /\bemployer(?: sponsored| provided| plan| coverage)?\b/.test(normalized) ||
    /\bgroup health\b/.test(normalized)
  ) {
    return 'commercial';
  }

  if (
    ['uninsured', 'none', 'no insurance', 'self pay', 'selfpay', 'cash pay'].includes(normalized)
  ) {
    return 'uninsured';
  }

  return 'unknown';
}

/** Compare only usable payer classes; unknown input cannot establish agreement. */
export function comparePayerToRecord(
  patientSaid: string | null | undefined,
  record: string | null | undefined
): boolean | null {
  const patientClass = normalizePayerClass(patientSaid);
  const recordClass = normalizePayerClass(record);
  if (patientClass === 'unknown' || recordClass === 'unknown') return null;
  return patientClass === recordClass;
}

/** Resolve the payer class that downstream routing rules may safely consume. */
export function resolveCoverageForRouting(
  patient: { payer?: string | null },
  latestObservation: {
    payerClass?: string | null;
    source?: string | null;
    matchesRecord?: boolean | null;
  } | null,
  eligibility?: { status: 'active' | 'inactive' | 'unavailable' | 'unknown' } | null
): { payerClass: RoutingPayerClass; confidence: CoverageConfidence } {
  const recordClass = normalizePayerClass(patient.payer);
  const observationClass = latestObservation
    ? normalizePayerClass(latestObservation.payerClass)
    : 'unknown';
  const hasRecord = recordClass !== 'unknown';
  const hasObservationClass = observationClass !== 'unknown';

  if (hasRecord && hasObservationClass && observationClass !== recordClass) {
    if (latestObservation?.source === 'care_team') {
      return { payerClass: observationClass, confidence: 'record_confirmed' };
    }
    return { payerClass: 'unknown', confidence: 'conflict' };
  }

  if (hasRecord && recordClass !== 'uninsured' && eligibility?.status === 'inactive') {
    return { payerClass: 'unknown', confidence: 'conflict' };
  }

  if (hasRecord) {
    if (hasObservationClass || eligibility?.status === 'active') {
      return { payerClass: recordClass, confidence: 'record_confirmed' };
    }
    return { payerClass: recordClass, confidence: 'record_only' };
  }

  if (hasObservationClass) {
    return { payerClass: observationClass, confidence: 'patient_only' };
  }

  return { payerClass: 'unknown', confidence: 'unknown' };
}
