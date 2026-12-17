/**
 * "Closing the linked item keeps the promise" (ADD-A2 §3,
 * FEATURE_ED_TRANSITIONS).
 *
 * When Heather hands an exception to a person she often tells the patient that
 * someone will follow up. That promise is recorded on the `heather_actions`
 * handoff row (`promised_to_patient_at`); it is KEPT when the linked item is
 * closed through the paths that already exist — `pendingItemRepository`
 * markCompleted and `escalationRepository` review/resolve/verify.
 *
 * There is exactly ONE close path, and this is it. Both repositories call the
 * same one-statement update (`setPromiseKeptByRef`, whose
 * `WHERE promise_kept_at IS NULL` makes it exactly-once), and
 * `packages/triage/src/heather-actions.ts` `keepPromiseForClosedRef` is a thin
 * wrapper over the same call. Do not add a second one.
 *
 * Lives in storage because storage cannot import triage. The repository import
 * is lazy for the same reason the ledger's own writers use a lazy one: a
 * repository that reaches the Drizzle client at import time must not be pulled
 * into a process that has no database.
 *
 * Never throws and never blocks anything meaningful: with the flag off it does
 * not even resolve the repository, and any failure is logged and swallowed. A
 * close must never fail because its bookkeeping did.
 */

import type { HeatherActionRefType } from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('heather-promise-close');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function edTransitionsEnabled(): boolean {
  const raw = process.env.FEATURE_ED_TRANSITIONS;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

/** Stamps `promise_kept_at` once on every open handoff linked to this ref. */
export async function keepPromiseOnClose(
  refType: HeatherActionRefType,
  refId: string,
  at: Date = new Date()
): Promise<number> {
  if (!edTransitionsEnabled() || !refId) return 0;
  try {
    const { heatherActionRepository } = await import('../repositories/heather-action-repository');
    const rows = await heatherActionRepository.setPromiseKeptByRef(refType, refId, at);
    return rows.length;
  } catch (error) {
    logger.error('Failed to keep a Heather promise on close (non-blocking)', {
      refType,
      refId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}
