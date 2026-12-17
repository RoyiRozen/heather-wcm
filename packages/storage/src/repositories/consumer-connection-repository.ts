/**
 * Consumer Connection Repository (Consumer Heather, migration 0079)
 *
 * The connectors a consumer links — Gmail, Google Calendar, Oura, MyChart.
 * This module is the ONLY place connector tokens are encrypted or decrypted:
 * callers hand in plaintext tokens and get plaintext tokens back; the row's
 * `accessTokenEnc` / `refreshTokenEnc` columns only ever hold secret-box
 * envelopes (packages/common/src/secret-box.ts, AES-256-GCM, key
 * CONNECTOR_TOKEN_ENCRYPTION_KEY). If the key is unset, writes throw — a
 * connection can never be stored in the clear.
 *
 * Invariants kept HERE (single write path):
 *   - one row per (patient, provider): reconnects update in place
 *   - `revoked` / `expired` rows never keep usable tokens (revoke wipes them)
 *   - anything returned to the web/chat layer goes through
 *     summarizeConnection(), which strips the token columns entirely
 *
 * Also hosts the connector waitlist ("coming soon" clicks) — same surface.
 */

import { and, desc, eq, lte, sql } from 'drizzle-orm';
import {
  db,
  consumerConnections,
  connectorWaitlist,
  type ConsumerConnection,
  type ConsumerConnectionProvider,
  type ConsumerConnectionStatus,
  type ConnectorWaitlistEntry,
  type NewConsumerConnection,
} from '../db';
import { createLogger } from '../../../common/src/logger';
import { decryptSecret, encryptSecret } from '../../../common/src/secret-box';

const logger = createLogger('consumer-connection-repository');

/** Providers whose tokens come from ONE Google OAuth grant (shared token set). */
export const GOOGLE_PROVIDERS: readonly ConsumerConnectionProvider[] = [
  'gmail',
  'google_calendar',
] as const;

export interface ConnectionTokens {
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: Date | null;
}

export interface UpsertConnectedParams {
  patientId: string;
  provider: ConsumerConnectionProvider;
  externalAccountId?: string | null;
  tokens: {
    accessToken: string;
    refreshToken?: string | null;
    expiresAt?: Date | null;
  };
  scopes?: string[];
  metadata?: Record<string, unknown>;
  connectedAt?: Date;
}

/** Token-free view safe to send to the web app / chat tools. */
export interface ConsumerConnectionSummary {
  id: string;
  provider: ConsumerConnectionProvider;
  status: ConsumerConnectionStatus;
  externalAccountId: string | null;
  scopes: string[];
  connectedAt: Date | null;
  tokenExpiresAt: Date | null;
  lastUsedAt: Date | null;
  lastError: string | null;
  revokedAt: Date | null;
}

export function summarizeConnection(row: ConsumerConnection): ConsumerConnectionSummary {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    externalAccountId: row.externalAccountId ?? null,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    connectedAt: row.connectedAt ?? null,
    tokenExpiresAt: row.tokenExpiresAt ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
    lastError: row.lastError ?? null,
    revokedAt: row.revokedAt ?? null,
  };
}

/**
 * Pure: turn plaintext tokens into the encrypted column values for an upsert.
 * Exported so the round-trip can be unit-tested without a database. Throws
 * SecretBoxKeyError when CONNECTOR_TOKEN_ENCRYPTION_KEY is unset.
 */
export function buildConnectionUpsertValues(params: UpsertConnectedParams): NewConsumerConnection {
  const now = params.connectedAt ?? new Date();
  return {
    patientId: params.patientId,
    provider: params.provider,
    status: 'connected',
    externalAccountId: params.externalAccountId ?? null,
    accessTokenEnc: encryptSecret(params.tokens.accessToken),
    refreshTokenEnc: params.tokens.refreshToken ? encryptSecret(params.tokens.refreshToken) : null,
    tokenExpiresAt: params.tokens.expiresAt ?? null,
    scopes: params.scopes ?? [],
    metadata: params.metadata ?? {},
    connectedAt: now,
    lastRefreshedAt: now,
    lastError: null,
    revokedAt: null,
    updatedAt: now,
  };
}

/** Pure: decrypt a row's token columns. Null columns stay null. */
export function decryptConnectionTokens(row: ConsumerConnection): ConnectionTokens {
  return {
    accessToken: row.accessTokenEnc ? decryptSecret(row.accessTokenEnc) : null,
    refreshToken: row.refreshTokenEnc ? decryptSecret(row.refreshTokenEnc) : null,
    expiresAt: row.tokenExpiresAt ?? null,
  };
}

export class ConsumerConnectionRepository {
  /**
   * Insert-or-update the (patient, provider) row as `connected` with fresh
   * encrypted tokens. Reconnecting after expiry/revocation reuses the row.
   */
  async upsertConnected(params: UpsertConnectedParams): Promise<ConsumerConnection> {
    const values = buildConnectionUpsertValues(params);
    logger.info('Upserting consumer connection', {
      patientId: params.patientId,
      provider: params.provider,
      scopes: values.scopes,
    });
    return this.writeUpsert(values);
  }

  /** Raw upsert — separated so tests can assert on the values without a DB. */
  protected async writeUpsert(values: NewConsumerConnection): Promise<ConsumerConnection> {
    const [row] = await db
      .insert(consumerConnections)
      .values(values)
      .onConflictDoUpdate({
        target: [consumerConnections.patientId, consumerConnections.provider],
        set: {
          status: values.status,
          externalAccountId: values.externalAccountId,
          accessTokenEnc: values.accessTokenEnc,
          refreshTokenEnc: values.refreshTokenEnc,
          tokenExpiresAt: values.tokenExpiresAt,
          scopes: values.scopes,
          metadata: values.metadata,
          connectedAt: values.connectedAt,
          lastRefreshedAt: values.lastRefreshedAt,
          lastError: null,
          revokedAt: null,
          updatedAt: values.updatedAt,
        },
      })
      .returning();
    return row;
  }

  async findById(id: string): Promise<ConsumerConnection | undefined> {
    const rows = await db.select().from(consumerConnections).where(eq(consumerConnections.id, id)).limit(1);
    return rows[0];
  }

  async findByPatientAndProvider(
    patientId: string,
    provider: ConsumerConnectionProvider
  ): Promise<ConsumerConnection | undefined> {
    const rows = await db
      .select()
      .from(consumerConnections)
      .where(
        and(eq(consumerConnections.patientId, patientId), eq(consumerConnections.provider, provider))
      )
      .limit(1);
    return rows[0];
  }

  async listByPatient(patientId: string): Promise<ConsumerConnection[]> {
    return db
      .select()
      .from(consumerConnections)
      .where(eq(consumerConnections.patientId, patientId))
      .orderBy(consumerConnections.provider);
  }

  /** Token-free summaries for the web app / `get_my_connections` tool. */
  async listSummariesByPatient(patientId: string): Promise<ConsumerConnectionSummary[]> {
    const rows = await this.listByPatient(patientId);
    return rows.map(summarizeConnection);
  }

  /** True when the patient has a usable (status = connected) row for the provider. */
  async isConnected(patientId: string, provider: ConsumerConnectionProvider): Promise<boolean> {
    const row = await this.findByPatientAndProvider(patientId, provider);
    return row?.status === 'connected' && !!row.accessTokenEnc;
  }

  /**
   * Decrypted tokens for a connected provider, or null when there is no
   * usable connection. Stamps lastUsedAt. Callers (Google client, Oura client)
   * handle refresh through updateTokens().
   */
  async getTokens(
    patientId: string,
    provider: ConsumerConnectionProvider
  ): Promise<(ConnectionTokens & { connection: ConsumerConnection }) | null> {
    const row = await this.findByPatientAndProvider(patientId, provider);
    if (!row || row.status !== 'connected' || !row.accessTokenEnc) return null;
    const tokens = decryptConnectionTokens(row);
    await this.touchLastUsed(row.id);
    return { ...tokens, connection: row };
  }

  async touchLastUsed(id: string, at: Date = new Date()): Promise<void> {
    await db
      .update(consumerConnections)
      .set({ lastUsedAt: at, updatedAt: at })
      .where(eq(consumerConnections.id, id));
  }

  /**
   * After a token refresh: store the new access token (and refresh token if
   * the provider rotated it), clear any error, and mark connected again.
   */
  async updateTokens(
    id: string,
    tokens: { accessToken: string; refreshToken?: string | null; expiresAt?: Date | null },
    at: Date = new Date()
  ): Promise<ConsumerConnection | undefined> {
    const set: Partial<NewConsumerConnection> = {
      accessTokenEnc: encryptSecret(tokens.accessToken),
      tokenExpiresAt: tokens.expiresAt ?? null,
      status: 'connected',
      lastRefreshedAt: at,
      lastError: null,
      updatedAt: at,
    };
    if (tokens.refreshToken) set.refreshTokenEnc = encryptSecret(tokens.refreshToken);
    const rows = await db
      .update(consumerConnections)
      .set(set)
      .where(eq(consumerConnections.id, id))
      .returning();
    return rows[0];
  }

  /**
   * Mark a connection expired (refresh failed / testing-mode 7-day expiry) or
   * errored. Tokens are wiped on `expired` so a stale grant can't be replayed;
   * the user is asked to reconnect (which upserts fresh tokens).
   */
  async markStatus(
    id: string,
    status: Extract<ConsumerConnectionStatus, 'expired' | 'error' | 'pending'>,
    opts?: { error?: string | null; at?: Date }
  ): Promise<ConsumerConnection | undefined> {
    const at = opts?.at ?? new Date();
    const set: Partial<NewConsumerConnection> = {
      status,
      lastError: opts?.error ?? null,
      updatedAt: at,
    };
    if (status === 'expired') {
      set.accessTokenEnc = null;
      set.refreshTokenEnc = null;
      set.tokenExpiresAt = null;
    }
    const rows = await db
      .update(consumerConnections)
      .set(set)
      .where(eq(consumerConnections.id, id))
      .returning();
    return rows[0];
  }

  /** User-initiated disconnect: status revoked, tokens wiped. */
  async revoke(
    patientId: string,
    provider: ConsumerConnectionProvider,
    at: Date = new Date()
  ): Promise<ConsumerConnection | undefined> {
    logger.info('Revoking consumer connection', { patientId, provider });
    const rows = await db
      .update(consumerConnections)
      .set({
        status: 'revoked',
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        revokedAt: at,
        updatedAt: at,
      })
      .where(
        and(eq(consumerConnections.patientId, patientId), eq(consumerConnections.provider, provider))
      )
      .returning();
    return rows[0];
  }

  /**
   * Connected rows for a provider whose access token expires at/before
   * `expiringBefore` (refresh sweep). Rows with no expiry are excluded.
   */
  async findConnectedExpiringBefore(
    provider: ConsumerConnectionProvider,
    expiringBefore: Date,
    limit = 100
  ): Promise<ConsumerConnection[]> {
    return db
      .select()
      .from(consumerConnections)
      .where(
        and(
          eq(consumerConnections.provider, provider),
          eq(consumerConnections.status, 'connected'),
          lte(consumerConnections.tokenExpiresAt, expiringBefore)
        )
      )
      .orderBy(consumerConnections.tokenExpiresAt)
      .limit(limit);
  }
}

export const consumerConnectionRepository = new ConsumerConnectionRepository();

// ---------------------------------------------------------------------------
// Connector waitlist ("coming soon" clicks)
// ---------------------------------------------------------------------------

export class ConnectorWaitlistRepository {
  /** Idempotent: a second click on the same connector is a no-op. */
  async add(patientId: string, connector: string): Promise<ConnectorWaitlistEntry | undefined> {
    const normalized = connector.trim().toLowerCase();
    if (!normalized) return undefined;
    const rows = await db
      .insert(connectorWaitlist)
      .values({ patientId, connector: normalized })
      .onConflictDoNothing({
        target: [connectorWaitlist.patientId, connectorWaitlist.connector],
      })
      .returning();
    if (rows[0]) return rows[0];
    const existing = await db
      .select()
      .from(connectorWaitlist)
      .where(
        and(eq(connectorWaitlist.patientId, patientId), eq(connectorWaitlist.connector, normalized))
      )
      .limit(1);
    return existing[0];
  }

  async listByPatient(patientId: string): Promise<ConnectorWaitlistEntry[]> {
    return db
      .select()
      .from(connectorWaitlist)
      .where(eq(connectorWaitlist.patientId, patientId))
      .orderBy(desc(connectorWaitlist.createdAt));
  }

  /** Demand signal: how many distinct people asked for each connector. */
  async countByConnector(): Promise<Array<{ connector: string; count: number }>> {
    const rows = await db
      .select({
        connector: connectorWaitlist.connector,
        count: sql<number>`count(*)::int`,
      })
      .from(connectorWaitlist)
      .groupBy(connectorWaitlist.connector)
      .orderBy(desc(sql`count(*)`));
    return rows.map((r) => ({ connector: r.connector, count: Number(r.count) }));
  }
}

export const connectorWaitlistRepository = new ConnectorWaitlistRepository();
