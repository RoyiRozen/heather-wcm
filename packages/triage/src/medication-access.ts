/**
 * Medication access barriers + refill requests (Block 10, 2026-08-18).
 *
 * From the Aug 14 CTP session (Kay Strand RN): the med module confirmed
 * taking/pickup but never asked whether the patient was RUNNING OUT, and could
 * not record WHY a medicine was not picked up. Both are exactly the information
 * a care manager needs to act (denied → prior auth or alternative; cost →
 * assistance; stockout → different pharmacy) and neither was captured.
 *
 * Shape:
 *   * a structured reason enum lives on the medication row
 *     (medications.access_barrier_reason / _detail / _reported_at / _resolved_at
 *     + refill_requested_at, migration 0082);
 *   * every refill need or access barrier raises ONE care-team task as an
 *     escalation of promptType MEDICATION_REFILL_REQUEST_PROMPT_TYPE at level
 *     'urgent' — YELLOW = dashboard task + non-paging notice, which is what puts
 *     it on the patient profile "Open alerts" and the alerts feed and gives it
 *     dedup / notificationStatus for free. It never pages the on-call clinician.
 *   * the next call's agenda carries a VERIFICATION item until Heather confirms
 *     the medicine reached the patient (see buildCallAgenda → topicDetails.meds).
 *
 * `cost` and `transportation` are shared vocabulary with the ED appointment /
 * SDOH flows rather than new words, so reports can be joined across modules.
 *
 * Heather never tells the patient to call the pharmacy themselves — the whole
 * point is that the care team owns the fix and Heather closes the loop.
 */

export const MEDICATION_ACCESS_REASONS = [
  'denied_by_insurance',
  'prior_auth_required',
  'cost',
  'transportation',
  'pharmacy_stockout',
  'other',
] as const;

export type MedicationAccessReason = (typeof MEDICATION_ACCESS_REASONS)[number];

export function isMedicationAccessReason(value: unknown): value is MedicationAccessReason {
  return typeof value === 'string' && (MEDICATION_ACCESS_REASONS as readonly string[]).includes(value);
}

/** Escalation prompt id for the care-team task. Registered in escalation-prompts.ts. */
export const MEDICATION_REFILL_REQUEST_PROMPT_TYPE = 'medication-refill-request';

/** Care-team-facing labels for the structured reason (dashboard / alert text). */
export const MEDICATION_ACCESS_REASON_LABELS: Record<MedicationAccessReason, { en: string; es: string }> = {
  denied_by_insurance: { en: 'denied by insurance', es: 'negado por el seguro' },
  prior_auth_required: { en: 'prior authorization required', es: 'requiere autorización previa' },
  cost: { en: 'cost / could not afford', es: 'costo / no pudo pagarlo' },
  transportation: { en: 'no way to get to the pharmacy', es: 'sin transporte a la farmacia' },
  pharmacy_stockout: { en: 'pharmacy out of stock', es: 'farmacia sin existencias' },
  other: { en: 'other reason', es: 'otro motivo' },
};

export type RefillRequestInput = {
  medicationName: string;
  /** Present when the medicine was not picked up / started. */
  reason?: MedicationAccessReason | null;
  /** Free-text detail the patient gave (kept short). */
  detail?: string | null;
  /** True when the patient still has some but is running low. */
  needsRefill?: boolean;
};

/**
 * Build the escalation reason + patient message for the refill-request task.
 * The reason is what the care manager reads on the alert; it must say WHICH
 * drug and WHY, and be honest that the "why" is patient-reported.
 */
export function buildRefillRequestText(input: RefillRequestInput): {
  reason: string;
  patientMessage: string;
} {
  const drug = input.medicationName.trim();
  const detail = input.detail?.trim() ? ` ("${input.detail.trim()}")` : '';

  if (input.reason) {
    const label = MEDICATION_ACCESS_REASON_LABELS[input.reason].en;
    return {
      reason: `Refill / access barrier: ${drug} — not picked up or started, patient reports ${label}${detail}. Care team to resolve; Heather will verify next call.`,
      patientMessage: `Reported ${drug} was not picked up: ${label}${detail}.`,
    };
  }

  return {
    reason: `Refill request: ${drug} — patient reports running low / needing a refill${detail}. Care team to resolve; Heather will verify next call.`,
    patientMessage: `Reported running low on ${drug}; needs a refill${detail}.`,
  };
}

/**
 * What Heather says after the task is raised. Never "call your pharmacy" — the
 * care team owns the refill and Heather checks next call that it landed.
 */
export const REFILL_REQUEST_ACKNOWLEDGEMENT: { en: string; es: string } = {
  en: "I've asked your care team to sort out the refill. I'll check on my next call that it reached you.",
  es: 'Le he pedido a su equipo de cuidado que resuelva el resurtido. En mi próxima llamada confirmaré que le llegó.',
};

/** The one refill question the behavioral stage asks, exactly once, EN + ES. */
export const REFILL_ASK: { en: string; es: string } = {
  en: 'Do you have enough of your medicines, or is anything running low or needing a refill?',
  es: '¿Tiene suficiente de sus medicamentos, o algo se está acabando o necesita resurtido?',
};
