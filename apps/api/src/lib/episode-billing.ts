/**
 * Episode billing card, inpatient/TCM pathway ONLY (Part G, G10,
 * FEATURE_ED_TRANSITIONS).
 *
 * The billing SIMULATION (`billing-simulation.ts`) walks a fictional archetype.
 * This is the same catalog run against ONE REAL patient's rows so the care team
 * can see the TCM elements for the episode they are actually working.
 *
 * Three rules, all inherited from the simulation and enforced here too:
 *
 *   1. ED TREAT-AND-RELEASE NEVER STARTS A TCM PERIOD. The card is built only
 *      for a protocol whose template carries TCM rules (`isTcmProtocol`); for
 *      preset 7 (`ed_transitions_7day`) and every other ED preset this returns
 *      null and the route 404s. The repo rule is not restated in the UI — it is
 *      the reason the UI never renders.
 *   2. AI MINUTES ARE NEVER SILENTLY STAFF MINUTES. A contact made by Heather
 *      is `heather_ai`; `evaluateTcmEpisode` marks a Heather-only interactive
 *      contact `needs_attestation`, so no line is ever plain `ready`. The
 *      assertion lives in `everySupportedLineNeedsAttestation` below and in the
 *      test, exactly as the simulation asserts it.
 *   3. NOTHING IS FABRICATED. A fact we do not have is absent, not guessed:
 *      no discharge date → no card; no confirmed face-to-face visit → the visit
 *      requirement reads not met rather than inferring one from a booking.
 *
 * Pure: no DB, no clock, no LLM. `loadEpisodeBillingInput` (in
 * `episode-billing-loader.ts`) does the reading.
 */

import { localParts } from '../../../../packages/storage/src/lib/local-time';
import {
  evaluateTcmEpisode,
  type TcmContactAttempt,
  type TcmDischargeSetting,
  type TcmEpisodeEvaluation,
  type TcmEpisodeInputs,
} from '../../../../packages/storage/src/lib/tcm-billing-requirements';

/**
 * A calendar date in the patient's own time zone, `YYYY-MM-DD`. Every TCM
 * deadline is a local calendar date, so a discharge at 23:30 in New York must
 * not become the next day because the row is stored in UTC.
 */
export function localDateKey(at: Date, timeZone: string): string {
  const parts = localParts(at, timeZone);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** A completed call is a reached contact; every other status is an attempt. */
export function callWasReached(callStatus: string | null | undefined): boolean {
  return (callStatus ?? '').toLowerCase() === 'completed';
}

/** A contact this patient actually had, as the loader read it out of the rows. */
export interface EpisodeBillingContact {
  /** Patient-local calendar date, `YYYY-MM-DD`. */
  date: string;
  /** Who made it. A Heather call is `heather_ai` and can never be staff time. */
  actor: 'clinical_staff' | 'practitioner' | 'heather_ai';
  /** True only when a two-way exchange actually happened. */
  reached: boolean;
}

export interface EpisodeBillingInput {
  /** True only when the patient's protocol template carries TCM rules. */
  isTcmPathway: boolean;
  /** Patient-local `YYYY-MM-DD`, or null when no discharge date is recorded. */
  dischargeDate: string | null;
  dischargeSetting: TcmDischargeSetting | null;
  /** Discharged to home / community. Null when not recorded — never assumed. */
  dischargedToCommunity: boolean | null;
  contacts: EpisodeBillingContact[];
  /**
   * The face-to-face visit, ONLY when the care team confirmed it happened (an
   * attended appointment follow-up). A booked-but-not-attended visit is not a
   * visit, and a patient-reported one is `patient_reported`, which the
   * evaluator never auto-meets.
   */
  faceToFaceVisit: { date: string; source: 'care_team_confirmed' | 'patient_reported' } | null;
  /**
   * Medication reconciliation. Heather's med walk is a DRAFT
   * (`heather_draft`); only the care team completes a reconciliation.
   */
  medicationReconciliation: { date: string; completedBy: 'care_team' | 'heather_draft' } | null;
}

export interface EpisodeBillingCard {
  /** How the visit line was established, for the card's footnote. */
  visitSource: 'care_team_confirmed' | 'patient_reported' | 'none';
  /** The full evaluation — periods, deadlines, per-code requirement lines. */
  evaluation: TcmEpisodeEvaluation;
  /** Contacts, echoed so the card can show what it counted. */
  contacts: EpisodeBillingContact[];
  /**
   * Always true by construction (rule 2). Rendered as the card's standing
   * "needs attestation" line: no code is ever plain `ready`, because every
   * supported line rests on minutes or a decision a human must attest to.
   */
  needsAttestation: boolean;
}

/**
 * Rule 2, as a predicate. `ready` means a biller could drop the code with no
 * human sign-off; on this card that must never happen, because every element we
 * can verify rests on an AI contact or on an attestation the evaluator marks
 * `needs_attestation`. Exported so the test asserts exactly what the code does.
 */
export function everySupportedLineNeedsAttestation(evaluation: TcmEpisodeEvaluation): boolean {
  return evaluation.cpts.every((cpt) => cpt.readiness !== 'ready');
}

function toTcmContacts(contacts: EpisodeBillingContact[]): TcmContactAttempt[] {
  return contacts.map((contact) => ({
    date: contact.date,
    actor: contact.actor,
    reached: contact.reached,
  }));
}

/**
 * Build the card, or null when this episode has no TCM period to show:
 * a non-TCM pathway (every ED preset), or no recorded discharge date.
 */
export function buildEpisodeBillingCard(input: EpisodeBillingInput): EpisodeBillingCard | null {
  if (!input.isTcmPathway) return null;
  if (!input.dischargeDate) return null;
  // ED treat-and-release never starts a TCM period, whatever the preset says.
  if (input.dischargeSetting === 'emergency_department') return null;

  const inputs: TcmEpisodeInputs = {
    dischargeDate: input.dischargeDate,
    dischargeSetting: input.dischargeSetting,
    dischargedToCommunity: input.dischargedToCommunity,
    contacts: toTcmContacts(input.contacts),
    faceToFaceVisit: input.faceToFaceVisit,
    medicationReconciliation: input.medicationReconciliation,
  };

  const evaluation = evaluateTcmEpisode(inputs);

  return {
    visitSource: input.faceToFaceVisit?.source ?? 'none',
    evaluation,
    contacts: input.contacts,
    needsAttestation: true,
  };
}
