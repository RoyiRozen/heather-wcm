/**
 * Audit of calls to outside systems (0113): FHIR servers, Stedi, the PAS
 * payer, fax. Values-free by construction: `toIntegrationCallRow` copies an
 * explicit allow-list of fields, so an audit object that somehow carried a body,
 * a header or a token is dropped on the floor rather than stored.
 */
import { and, desc, eq, gte } from 'drizzle-orm';
import { db, integrationCalls, type IntegrationCall, type IntegrationVendor, type NewIntegrationCall } from '../db';

export interface IntegrationCallAudit {
  vendor: IntegrationVendor;
  operation: string;
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  errorCode: string | null;
  requestSha256: string;
  connectionId?: string | null;
  patientId?: string | null;
  careLoopId?: string | null;
  correlationId?: string | null;
  at?: Date;
}

/** Pure: the allow-listed row. Anything not named here never reaches the table. */
export function toIntegrationCallRow(audit: IntegrationCallAudit): NewIntegrationCall {
  const sha = typeof audit.requestSha256 === 'string' && /^[0-9a-f]{64}$/.test(audit.requestSha256) ? audit.requestSha256 : null;
  return {
    vendor: audit.vendor,
    operation: String(audit.operation).slice(0, 80),
    ok: Boolean(audit.ok),
    httpStatus: typeof audit.httpStatus === 'number' ? audit.httpStatus : null,
    latencyMs: Number.isFinite(audit.latencyMs) ? Math.round(audit.latencyMs) : null,
    errorCode: audit.errorCode ? String(audit.errorCode).slice(0, 40) : null,
    requestSha256: sha,
    connectionId: audit.connectionId ?? null,
    patientId: audit.patientId ?? null,
    careLoopId: audit.careLoopId ?? null,
    correlationId: audit.correlationId ? String(audit.correlationId).slice(0, 80) : null,
    ...(audit.at ? { at: audit.at } : {}),
  };
}

export class IntegrationCallRepository {
  async insert(audit: IntegrationCallAudit): Promise<void> {
    await db.insert(integrationCalls).values(toIntegrationCallRow(audit));
  }

  async listRecent(params: { vendor?: IntegrationVendor; since?: Date; limit?: number }): Promise<IntegrationCall[]> {
    return db
      .select()
      .from(integrationCalls)
      .where(
        and(
          params.vendor ? eq(integrationCalls.vendor, params.vendor) : undefined,
          params.since ? gte(integrationCalls.at, params.since) : undefined
        )
      )
      .orderBy(desc(integrationCalls.at))
      .limit(params.limit ?? 100);
  }
}

export const integrationCallRepository = new IntegrationCallRepository();
