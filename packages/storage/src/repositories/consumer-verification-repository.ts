/**
 * Consumer Phone Verification Repository (Consumer Heather, migration 0080)
 *
 * The phone-first funnel's only pre-account state. Codes are HMAC'd with
 * CONSUMER_CODE_HMAC_KEY (falls back to JWT_SECRET) — the plaintext 6-digit
 * code exists only in the SMS. Invariants kept here:
 *   - issuing a new code invalidates earlier live codes for that phone
 *   - a code is single-use (consumedAt) and dies after MAX_ATTEMPTS wrong tries
 *   - comparison is constant-time
 */

import { getJwtSecret } from '../../../common/src/auth';
import { createHmac, randomInt } from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import {
  db,
  consumerPhoneVerifications,
  type ConsumerPhoneVerification,
} from '../db';
import { createLogger } from '../../../common/src/logger';
import { secretsEqual } from '../../../common/src/secret-box';

const logger = createLogger('consumer-verification-repository');

export const CONSUMER_CODE_TTL_MINUTES = 10;
export const CONSUMER_CODE_MAX_ATTEMPTS = 5;

function hmacKey(): string {
  // Security review 2026-11-16: no published default on a deployed server.
  return (process.env.CONSUMER_CODE_HMAC_KEY?.trim() ? process.env.CONSUMER_CODE_HMAC_KEY : undefined) || getJwtSecret();
}

/** Pure: HMAC-SHA256 hex of a code, bound to the phone so a hash can't be replayed across numbers. */
export function hashVerificationCode(phone: string, code: string): string {
  return createHmac('sha256', hmacKey()).update(`${phone}:${code}`).digest('hex');
}

/** Pure: a fresh 6-digit code with leading zeros preserved. */
export function generateVerificationCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export type VerifyCodeOutcome =
  | { status: 'ok'; verification: ConsumerPhoneVerification }
  | { status: 'no_code' }
  | { status: 'expired' }
  | { status: 'too_many_attempts' }
  | { status: 'wrong'; attemptsLeft: number };

export class ConsumerVerificationRepository {
  /**
   * Issue a new code for a phone: expire any live earlier codes, insert the
   * new row, and return the PLAINTEXT code (for the SMS) plus the row.
   */
  async issue(params: {
    phone: string;
    firstName: string;
    funnel?: Record<string, unknown>;
    ipAddress?: string | null;
    now?: Date;
  }): Promise<{ code: string; verification: ConsumerPhoneVerification }> {
    const now = params.now ?? new Date();
    const code = generateVerificationCode();
    await db
      .update(consumerPhoneVerifications)
      .set({ expiresAt: now, updatedAt: now })
      .where(
        and(
          eq(consumerPhoneVerifications.phone, params.phone),
          isNull(consumerPhoneVerifications.consumedAt),
          gt(consumerPhoneVerifications.expiresAt, now)
        )
      );
    const [verification] = await db
      .insert(consumerPhoneVerifications)
      .values({
        phone: params.phone,
        codeHash: hashVerificationCode(params.phone, code),
        firstName: params.firstName,
        funnel: params.funnel ?? {},
        expiresAt: new Date(now.getTime() + CONSUMER_CODE_TTL_MINUTES * 60_000),
        ipAddress: params.ipAddress ?? null,
      })
      .returning();
    logger.info('Consumer verification code issued', {
      verificationId: verification.id,
      expiresAt: verification.expiresAt.toISOString(),
    });
    return { code, verification };
  }

  /** The most recent unconsumed row for a phone (live or not). */
  async findLatestForPhone(phone: string): Promise<ConsumerPhoneVerification | undefined> {
    const rows = await db
      .select()
      .from(consumerPhoneVerifications)
      .where(
        and(eq(consumerPhoneVerifications.phone, phone), isNull(consumerPhoneVerifications.consumedAt))
      )
      .orderBy(desc(consumerPhoneVerifications.createdAt))
      .limit(1);
    return rows[0];
  }

  /** How many codes were issued to a phone since `since` (resend throttling). */
  async countIssuedSince(phone: string, since: Date): Promise<number> {
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(consumerPhoneVerifications)
      .where(
        and(eq(consumerPhoneVerifications.phone, phone), gt(consumerPhoneVerifications.createdAt, since))
      );
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * Check a code. Wrong → attempts++ (and the row dies at MAX_ATTEMPTS).
   * Right → verifiedAt stamped; the caller consumes the row after account
   * creation succeeds (so a failed creation can be retried with the same code).
   */
  async verify(phone: string, code: string, now: Date = new Date()): Promise<VerifyCodeOutcome> {
    const row = await this.findLatestForPhone(phone);
    if (!row) return { status: 'no_code' };
    if (row.expiresAt.getTime() <= now.getTime()) return { status: 'expired' };
    if (row.attempts >= CONSUMER_CODE_MAX_ATTEMPTS) return { status: 'too_many_attempts' };

    const expected = row.codeHash;
    const actual = hashVerificationCode(phone, code.trim());
    if (!secretsEqual(expected, actual)) {
      const [updated] = await db
        .update(consumerPhoneVerifications)
        .set({ attempts: sql`${consumerPhoneVerifications.attempts} + 1`, updatedAt: now })
        .where(eq(consumerPhoneVerifications.id, row.id))
        .returning();
      const attemptsLeft = Math.max(0, CONSUMER_CODE_MAX_ATTEMPTS - (updated?.attempts ?? row.attempts + 1));
      return { status: 'wrong', attemptsLeft };
    }

    const [verified] = await db
      .update(consumerPhoneVerifications)
      .set({ verifiedAt: row.verifiedAt ?? now, updatedAt: now })
      .where(eq(consumerPhoneVerifications.id, row.id))
      .returning();
    return { status: 'ok', verification: verified ?? row };
  }

  async consume(id: string, now: Date = new Date()): Promise<void> {
    await db
      .update(consumerPhoneVerifications)
      .set({ consumedAt: now, updatedAt: now })
      .where(eq(consumerPhoneVerifications.id, id));
  }

  /** Housekeeping: delete unconsumed rows expired more than `olderThanHours` ago. */
  async purgeExpired(olderThanHours = 24, now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - olderThanHours * 3_600_000);
    const rows = await db
      .delete(consumerPhoneVerifications)
      .where(
        and(
          isNull(consumerPhoneVerifications.consumedAt),
          lt(consumerPhoneVerifications.expiresAt, cutoff)
        )
      )
      .returning({ id: consumerPhoneVerifications.id });
    return rows.length;
  }
}

export const consumerVerificationRepository = new ConsumerVerificationRepository();
