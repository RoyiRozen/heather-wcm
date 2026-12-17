/**
 * A small named lease on one `system_settings` row: "only one runner at a time".
 *
 * Why a row and not a Postgres advisory lock: the app talks to Neon through a
 * pooler, where a session-level lock is not held across statements. One atomic
 * statement decides here instead: insert the row, or take it over when it
 * belongs to the same owner (a renewal) or has expired. The database clock
 * decides expiry, so two machines never disagree about the time.
 *
 * A lease is not a job claim. It stops two processes doing the same pass at the
 * same moment (two schedulers during a deploy, the Vercel cron beside the
 * in-process run); each job still claims its own rows.
 */
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('job-lease');

/** `acquired` = this owner holds it now. `held` = another owner holds an unexpired lease. `error` = could not tell. */
export type LeaseResult = 'acquired' | 'held' | 'error';

const KEY_PREFIX = 'lease:';

export function leaseKey(name: string): string {
  const key = `${KEY_PREFIX}${name}`;
  if (!/^lease:[a-z0-9_.:-]{1,80}$/.test(key)) {
    throw new Error(`Invalid lease name: ${name}`);
  }
  return key;
}

export async function tryAcquireLease(input: { name: string; owner: string; ttlMs: number }): Promise<LeaseResult> {
  const key = leaseKey(input.name);
  const ttlMs = Math.max(1_000, Math.floor(input.ttlMs));
  try {
    const result = await db.execute(sql`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (
        ${key},
        json_build_object(
          'owner', ${input.owner}::text,
          'expiresAt', now() + (${ttlMs}::bigint * interval '1 millisecond')
        )::text,
        now()
      )
      ON CONFLICT (key) DO UPDATE
        SET value = EXCLUDED.value, updated_at = now()
        WHERE (system_settings.value::jsonb ->> 'owner') = ${input.owner}::text
           OR (system_settings.value::jsonb ->> 'expiresAt')::timestamptz <= now()
      RETURNING key
    `);
    return result.rows.length > 0 ? 'acquired' : 'held';
  } catch (error) {
    logger.warn('Lease check failed', {
      lease: input.name,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'error';
  }
}

/** Give the lease up early. Only the owner's own lease is removed. Never throws. */
export async function releaseLease(input: { name: string; owner: string }): Promise<void> {
  try {
    await db.execute(sql`
      DELETE FROM system_settings
      WHERE key = ${leaseKey(input.name)}
        AND (value::jsonb ->> 'owner') = ${input.owner}::text
    `);
  } catch (error) {
    logger.warn('Lease release failed', {
      lease: input.name,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
