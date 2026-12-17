/**
 * Who is calling Heather back? (Block 18, 2026-08-18)
 *
 * When a patient calls Heather's number, nothing resolved who they were beyond
 * a bare `findByPhone(From)` — exact string match, first row, no active filter,
 * and no story for zero or multiple matches. This is the single resolver:
 * E.164-normalize the caller id, match ACTIVE patients (optOutAt null) on their
 * stored phone in either the E.164 or the bare-digits form, and return exactly
 * one of `single | none | multiple`. The caller (realtime enrichment) decides
 * what the session sounds like; nothing here speaks to the patient and nothing
 * here reveals PHI — the identity gate still runs before any of that.
 *
 * Every attempt is logged (`voice.inbound.resolved`) with the outcome and
 * candidate COUNT — never the numbers or names.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db';
import { patients, type Patient } from '../schema';
import { normalizePatientPhoneNumber } from '../../../common/src/phone';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('inbound-caller-resolution');

/**
 * Dec 1, 2026 (tester feedback): a /try tester who missed Heather's call and
 * called back reached her as an unknown caller, because a tester's synthetic
 * patient carries a placeholder phone. With FEATURE_TESTER_WORKFLOW on, a
 * caller who matches no patient is matched to the test patient of the newest
 * tester session on that number, active in the last TESTER_CALLBACK_WINDOW_MS.
 * Real patients always win (this runs only when nobody matched).
 */
export const TESTER_CALLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;

function testerWorkflowOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true', 'yes', 'on'].includes((env.FEATURE_TESTER_WORKFLOW ?? '').trim().toLowerCase());
}

export interface TesterCallbackLookup {
  findRecentPatientIdForPhone(phones: string[], since: Date): Promise<string | null>;
  findPatient(id: string): Promise<Patient | null>;
}

const realTesterLookup: TesterCallbackLookup = {
  async findRecentPatientIdForPhone(phones, since) {
    const { testerRepository } = await import('../repositories/tester-repository');
    return testerRepository.findRecentPatientIdForPhone(phones, since);
  },
  async findPatient(id) {
    const [row] = await db.select().from(patients).where(and(eq(patients.id, id), isNull(patients.optOutAt))).limit(1);
    return row ?? null;
  },
};

/** The tester's own test patient for this caller, or null. Never throws. */
export async function resolveTesterCallback(
  candidates: string[],
  deps: { lookup?: TesterCallbackLookup; env?: NodeJS.ProcessEnv; now?: Date } = {}
): Promise<Patient | null> {
  if (candidates.length === 0 || !testerWorkflowOn(deps.env)) return null;
  const lookup = deps.lookup ?? realTesterLookup;
  try {
    const since = new Date((deps.now ?? new Date()).getTime() - TESTER_CALLBACK_WINDOW_MS);
    const patientId = await lookup.findRecentPatientIdForPhone(candidates, since);
    return patientId ? await lookup.findPatient(patientId) : null;
  } catch (error) {
    logger.warn('Tester callback lookup failed; treating as unknown', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export type InboundCallerResolution =
  | { outcome: 'single'; patient: Patient; candidates: 1 }
  | { outcome: 'none'; patient: null; candidates: 0 }
  | { outcome: 'multiple'; patient: null; candidates: number };

/** The phone strings a stored row might hold for this caller. */
export function phoneMatchCandidates(from: string | null | undefined): string[] {
  const normalized = normalizePatientPhoneNumber(from);
  if (!normalized.ok) return [];
  const e164 = normalized.e164;
  const digits = e164.replace(/\D/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return Array.from(new Set([e164, digits, national].filter(Boolean)));
}

/** Pure decision from a candidate list — exported for tests. */
export function resolveFromCandidates(rows: Patient[]): InboundCallerResolution {
  const active = rows.filter((p) => !p.optOutAt);
  if (active.length === 1) return { outcome: 'single', patient: active[0], candidates: 1 };
  if (active.length === 0) return { outcome: 'none', patient: null, candidates: 0 };
  return { outcome: 'multiple', patient: null, candidates: active.length };
}

export async function resolveInboundCaller(from: string | null | undefined): Promise<InboundCallerResolution> {
  const candidates = phoneMatchCandidates(from);
  let rows: Patient[] = [];
  if (candidates.length > 0) {
    try {
      rows = await db
        .select()
        .from(patients)
        .where(and(inArray(patients.phone, candidates), isNull(patients.optOutAt)));
    } catch (error) {
      logger.warn('Inbound caller lookup failed; treating as unknown', {
        error: error instanceof Error ? error.message : String(error),
      });
      rows = [];
    }
  }
  let resolution = resolveFromCandidates(rows);
  let testerCallback = false;
  if (resolution.outcome === 'none') {
    const tester = await resolveTesterCallback(candidates);
    if (tester) {
      resolution = { outcome: 'single', patient: tester, candidates: 1 };
      testerCallback = true;
    }
  }
  logger.info('Inbound caller resolved', {
    callflowEvent: 'voice.inbound.resolved',
    outcome: resolution.outcome,
    candidates: resolution.candidates,
    normalizable: candidates.length > 0,
    patientId: resolution.patient?.id,
    ...(testerCallback ? { testerCallback: true } : {}),
  });
  return resolution;
}
