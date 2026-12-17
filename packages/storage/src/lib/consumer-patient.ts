/**
 * Consumer patient marker (Consumer Heather).
 *
 * A consumer is a patient created by /api/consumer/verify. The row is a
 * normal `patients` row in an `individual` org; what makes it a consumer is
 * `caseContext.source === 'consumer_signup'` (the B2C funnel writes
 * `source: 'b2c_signup'` the same way). Two hot paths read this without a
 * join or a protocol lookup:
 *   - the Twilio SMS webhook (route the turn to the consumer brain)
 *   - escalation notification routing (family seats only — never a clinician)
 *
 * Kept in packages/storage so both apps/api and packages/triage can import it
 * without a dependency on either.
 */

import type { Patient } from '../schema';

export const CONSUMER_SIGNUP_SOURCE = 'consumer_signup';

export interface ConsumerCaseContext {
  source: typeof CONSUMER_SIGNUP_SOURCE;
  handles?: string[];
  freeText?: string;
  signedUpAt?: string;
  timezone?: string;
  [key: string]: unknown;
}

/** Parse the JSON caseContext defensively (it is free-form text in the schema). */
export function parseCaseContext(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function isConsumerPatient(
  patient: Pick<Patient, 'caseContext'> | null | undefined
): boolean {
  if (!patient) return false;
  const ctx = parseCaseContext(patient.caseContext);
  return ctx?.source === CONSUMER_SIGNUP_SOURCE;
}

export function getConsumerCaseContext(
  patient: Pick<Patient, 'caseContext'> | null | undefined
): ConsumerCaseContext | null {
  if (!patient) return null;
  const ctx = parseCaseContext(patient.caseContext);
  return ctx?.source === CONSUMER_SIGNUP_SOURCE ? (ctx as ConsumerCaseContext) : null;
}

/** Build the caseContext JSON for a new consumer patient. */
export function buildConsumerCaseContext(input: {
  handles?: string[];
  freeText?: string | null;
  timezone?: string | null;
  signedUpAt?: Date;
}): string {
  const ctx: ConsumerCaseContext = {
    source: CONSUMER_SIGNUP_SOURCE,
    handles: input.handles ?? [],
    signedUpAt: (input.signedUpAt ?? new Date()).toISOString(),
  };
  if (input.freeText?.trim()) ctx.freeText = input.freeText.trim().slice(0, 500);
  if (input.timezone) ctx.timezone = input.timezone;
  return JSON.stringify(ctx);
}
