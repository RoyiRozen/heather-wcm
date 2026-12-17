/**
 * Refill barrier routing (CTP #3 Block 5.3, 2026-09-04).
 *
 * Kay walked through her own workflow on Aug 21, and it is the spec: "Call the
 * pharmacy. Do they deliver? Can home health pick it up? What's the barrier?
 * Once I identify the barrier... it's actually gonna be us just reaching out to
 * her care team, asking them to put in an order for a refill."
 *
 * Heather's job is the first half — identify the barrier while she already has
 * the patient on the phone — and then hand a care manager something they can
 * act on in one tap instead of a transcript they have to read and re-derive.
 *
 * Deliberate limits, so this ships honestly:
 *
 * - TWO questions, not an intake form. Which pharmacy, and can someone collect
 *   it or does it need delivering. Kay asks those two because they are the ones
 *   that change what happens next.
 * - Sending stays MANUAL. There is no e-prescribe or fax integration here, and
 *   a "sent" button that only marks a row is a lie the care team would find out
 *   about at the worst moment. Both messages are drafted; a human sends them.
 * - Heather never tells the patient to call the pharmacy or the insurer. That
 *   is the inversion the plan asks for (B17): Heather and the care team chase
 *   the refill, not the patient.
 *
 * Pure — the caller raises the item.
 */

export const REFILL_REQUEST_ITEM_TYPE = 'refill_request';

export type RefillFulfilment = 'pickup' | 'delivery' | 'unknown';

export interface RefillRequestInput {
  medicationName: string;
  /** Pharmacy name — a neighbourhood is enough, per the plan. */
  pharmacy: string | null;
  fulfilment: RefillFulfilment;
  /** The patient's own words about running out. */
  quote: string;
}

/** The two questions, and only these two. */
export function buildRefillQuestions(language: 'en' | 'es' = 'en'): string[] {
  return language === 'es'
    ? ['¿Cuál es su farmacia?', '¿Alguien puede recogerlo, o necesita que se lo entreguen?']
    : ['Which pharmacy do you use?', 'Can someone pick it up, or do you need it delivered?'];
}

/** What Heather says. A commitment, and no names (Block 1.2). */
export function buildRefillPatientLine(language: 'en' | 'es' = 'en'): string {
  return language === 'es'
    ? 'Su equipo de atención se encargará de que le llegue.'
    : 'Your care team will work on getting it to you.';
}

/**
 * The message a care manager sends to the prescriber. Written so it can be
 * copied verbatim — a draft that still needs editing is a draft nobody uses.
 */
export function buildPrescriberRefillDraft(input: RefillRequestInput): string {
  const pharmacy = input.pharmacy?.trim() ? ` Pharmacy: ${input.pharmacy.trim()}.` : '';
  const fulfilment =
    input.fulfilment === 'delivery'
      ? ' Delivery requested.'
      : input.fulfilment === 'pickup'
        ? ' Someone can collect it.'
        : '';
  return `Patient reports running out of ${input.medicationName}.${pharmacy}${fulfilment} Please send a refill.`;
}

/** The message to the pharmacy, for the same reason. */
export function buildPharmacyRefillDraft(input: RefillRequestInput): string {
  const fulfilment =
    input.fulfilment === 'delivery'
      ? ' The patient needs it delivered.'
      : input.fulfilment === 'pickup'
        ? ' Someone will collect it.'
        : '';
  return `Checking on a refill for ${input.medicationName} for this patient.${fulfilment} Is it ready, and is there anything holding it up?`;
}

/** The care-team item, with both drafts attached. */
export function buildRefillRequestItem(input: RefillRequestInput): {
  text: string;
  prescriberDraft: string;
  pharmacyDraft: string;
} {
  const pharmacy = input.pharmacy?.trim() || 'pharmacy not named';
  const fulfilment =
    input.fulfilment === 'unknown' ? 'pickup/delivery not established' : input.fulfilment;
  return {
    text: `Refill needed: ${input.medicationName} (${pharmacy}, ${fulfilment}). Patient said: "${input.quote.trim().slice(0, 200)}"`,
    prescriberDraft: buildPrescriberRefillDraft(input),
    pharmacyDraft: buildPharmacyRefillDraft(input),
  };
}

/** Phrases that hand the chase back to the patient. Pinned by test. */
export const FORBIDDEN_REFILL_BURDEN_PHRASES = [
  'call your pharmacy',
  'call the pharmacy',
  'call your insurance',
  'contact your pharmacy',
  'you should call',
  'reach out to the pharmacy',
] as const;

export type RefillCloseOutcome = 'heather_autonomous' | 'care_team' | 'open';

/**
 * How the refill loop closes, which is also what feeds the resolution rate.
 *
 * `heather_autonomous` requires BOTH that the patient confirmed the medicine
 * arrived AND that no care-team work beyond the one approving tap was needed.
 * Anything else is a care-team close — honest, and still a good outcome.
 */
export function resolveRefillClose(input: {
  patientConfirmedArrival: boolean;
  careTeamActionBeyondApproval: boolean;
}): { outcome: RefillCloseOutcome; patientActionRequired: boolean; verification: string | null } {
  if (!input.patientConfirmedArrival) {
    return { outcome: 'open', patientActionRequired: false, verification: null };
  }
  if (input.careTeamActionBeyondApproval) {
    return {
      outcome: 'care_team',
      patientActionRequired: false,
      verification: 'patient confirmed the medication arrived',
    };
  }
  return {
    outcome: 'heather_autonomous',
    patientActionRequired: false,
    verification: 'patient confirmed the medication arrived on a later call',
  };
}

/** Asked on the next call so the loop actually closes. */
export function buildRefillFollowUp(
  medicationName: string,
  language: 'en' | 'es' = 'en'
): string {
  return language === 'es'
    ? `¿Ya le llegó ${medicationName}?`
    : `Did your ${medicationName} reach you?`;
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isRefillRoutingEnabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.FEATURE_REFILL_ROUTING || '').trim().toLowerCase());
}

/** Prompt block (flag ON only). */
export function buildRefillRoutingBlock(language: 'en' | 'es' = 'en'): string {
  const questions = buildRefillQuestions(language);
  if (language === 'es') {
    return [
      '=== CUANDO SE QUEDÓ SIN MEDICAMENTO ===',
      `- Haga SOLO dos preguntas: "${questions[0]}" y "${questions[1]}"`,
      `- Luego diga: "${buildRefillPatientLine('es')}" — sin nombrar a nadie.`,
      '- NUNCA le diga que llame él mismo a la farmacia o al seguro. De eso se encarga el equipo.',
    ].join('\n');
  }
  return [
    '=== WHEN THEY HAVE RUN OUT ===',
    `- Ask ONLY two questions: "${questions[0]}" and "${questions[1]}" Those two are what change what happens next.`,
    `- Then say: "${buildRefillPatientLine('en')}" — and name no one.`,
    '- NEVER tell the patient to call the pharmacy or their insurance themselves. The care team owns the chase; that is the entire point.',
  ].join('\n');
}
