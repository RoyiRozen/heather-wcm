/**
 * EHR connection storage (0113, FEATURE_EHR_FHIR).
 *
 * `privateKeyEnvName` is only ever the NAME of an env var matching
 * EHR_PRIVATE_KEY_ENV_NAME; this repository validates it before every write (a
 * DB CHECK enforces it too). `claimPoll` is the compare-and-set that keeps the
 * cron route and the in-process pass from polling one connection twice.
 */
import { and, asc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { EHR_PRIVATE_KEY_ENV_NAME } from '../../../common/src/fhir/auth';
import { db, ehrConnections, type EhrConnection, type NewEhrConnection } from '../db';

/** A poll claim older than this is treated as abandoned (crashed runner). */
export const POLL_CLAIM_STALE_MS = 10 * 60_000;

export class EhrConnectionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EhrConnectionValidationError';
  }
}

export function assertValidConnectionFields(data: Partial<NewEhrConnection>): void {
  if (data.privateKeyEnvName != null && !EHR_PRIVATE_KEY_ENV_NAME.test(data.privateKeyEnvName)) {
    throw new EhrConnectionValidationError('private key env name must match ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$');
  }
  if (data.fhirBaseUrl != null) {
    try {
      const url = new URL(data.fhirBaseUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol');
    } catch {
      throw new EhrConnectionValidationError('fhir base url must be an http(s) URL');
    }
  }
}

export class EhrConnectionRepository {
  async create(data: NewEhrConnection): Promise<EhrConnection> {
    assertValidConnectionFields(data);
    const [row] = await db.insert(ehrConnections).values(data).returning();
    return row;
  }

  async getById(id: string): Promise<EhrConnection | undefined> {
    const [row] = await db.select().from(ehrConnections).where(eq(ehrConnections.id, id)).limit(1);
    return row;
  }

  /** Org-scoped (null = all orgs, [] = none). */
  async list(organizationIds: string[] | null): Promise<EhrConnection[]> {
    if (organizationIds && organizationIds.length === 0) return [];
    return db
      .select()
      .from(ehrConnections)
      .where(organizationIds ? inArray(ehrConnections.organizationId, organizationIds) : undefined)
      .orderBy(asc(ehrConnections.createdAt));
  }

  async findByOrgAndLabel(organizationId: string, label: string): Promise<EhrConnection | undefined> {
    const [row] = await db
      .select()
      .from(ehrConnections)
      .where(and(eq(ehrConnections.organizationId, organizationId), eq(ehrConnections.label, label)))
      .limit(1);
    return row;
  }

  async update(id: string, patch: Partial<NewEhrConnection>): Promise<EhrConnection | undefined> {
    assertValidConnectionFields(patch);
    const [row] = await db
      .update(ehrConnections)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(ehrConnections.id, id))
      .returning();
    return row;
  }

  /** Record a connection failure. `message` must be a short message, never a response body. */
  async markError(id: string, message: string): Promise<void> {
    await db
      .update(ehrConnections)
      .set({ status: 'error', lastError: message.slice(0, 500), updatedAt: new Date() })
      .where(eq(ehrConnections.id, id));
  }

  async listPollable(): Promise<EhrConnection[]> {
    return db
      .select()
      .from(ehrConnections)
      .where(and(eq(ehrConnections.status, 'active'), eq(ehrConnections.pollEnabled, true)))
      .orderBy(asc(ehrConnections.createdAt));
  }

  /** CAS claim: succeeds only when unclaimed or the previous claim went stale. */
  async claimPoll(id: string, now: Date, staleMs = POLL_CLAIM_STALE_MS): Promise<EhrConnection | null> {
    const staleBefore = new Date(now.getTime() - staleMs);
    const [row] = await db
      .update(ehrConnections)
      .set({ pollClaimedAt: now })
      .where(
        and(
          eq(ehrConnections.id, id),
          or(isNull(ehrConnections.pollClaimedAt), lt(ehrConnections.pollClaimedAt, staleBefore))
        )
      )
      .returning();
    return row ?? null;
  }

  /** Release a claim; `polledAt` moves the watermark only on a successful pass. */
  async releasePoll(id: string, polledAt: Date | null): Promise<void> {
    await db
      .update(ehrConnections)
      .set({ pollClaimedAt: null, ...(polledAt ? { lastPolledAt: polledAt } : {}), updatedAt: new Date() })
      .where(eq(ehrConnections.id, id));
  }
}

export const ehrConnectionRepository = new EhrConnectionRepository();
