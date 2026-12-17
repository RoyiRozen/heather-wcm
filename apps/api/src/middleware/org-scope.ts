/**
 * Organization scoping middleware (PACE tenancy / HIPAA isolation).
 *
 * Resolves the authenticated user's active org memberships once per request
 * and exposes them as `req.orgScope`:
 *
 *   - `organizationIds: null`  → UNSCOPED. The user has no org memberships
 *     (legacy pilot staff, existing single-tenant deploys). Behavior-preserving:
 *     they see everything, exactly as before orgs existed.
 *   - `organizationIds: string[]` → SCOPED. The user belongs to ≥1 org and may
 *     only see patients/escalations whose `patients.organizationId` is in the
 *     list. Org-less (legacy, organizationId = NULL) patients stay visible to
 *     unscoped users only.
 *
 * The moment a second PACE program is provisioned, its staff are added as
 * organization members and isolation is enforced automatically — no flag.
 *
 * Never throws; a lookup failure degrades to unscoped (matching today's
 * behavior) rather than 500-ing every clinical read.
 */

import type { Request, Response, NextFunction } from 'express';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { createLogger } from '../../../../packages/common/src/logger';
import { isFeatureEnabled } from '../lib/feature-flags';

const logger = createLogger('org-scope');

export interface OrgScope {
  /** null = unscoped (platform staff / legacy); array = only these org ids are visible. Empty array = deny. */
  organizationIds: string[] | null;
}

declare global {
  namespace Express {
    interface Request {
      orgScope?: OrgScope;
    }
  }
}

/**
 * Platform roles are cross-org by decision (doc 12 §1, Royi 2026-07-12):
 * admin + developer only. Everyone else (case_manager, reviewer, user) is
 * scoped to their org memberships.
 */
export function isPlatformRole(role: string | undefined | null): boolean {
  return role === 'admin' || role === 'developer';
}

/**
 * Compute a user's scope. Behavior matrix:
 * - platform role → null (unscoped, always)
 * - has active memberships → those org ids
 * - no memberships: flag OFF → null (legacy sees-all, today's behavior);
 *   flag ON → [] (deny — an unassigned user sees nothing until an admin
 *   assigns them in the Organizations tab)
 * - resolution failure: flag OFF → null (fail-open, today's behavior);
 *   flag ON → [] for non-platform users (fail-closed)
 */
export async function computeOrgScope(user: {
  id: string;
  role?: string;
}): Promise<OrgScope> {
  if (isPlatformRole(user.role)) return { organizationIds: null };
  const isolation = isFeatureEnabled('FEATURE_ORG_ISOLATION');
  try {
    const orgIds = await organizationRepository.listActiveOrgIdsForUser(user.id);
    if (orgIds.length > 0) return { organizationIds: orgIds };
    return { organizationIds: isolation ? [] : null };
  } catch (error) {
    logger.error('Failed to resolve org scope', error, { userId: user.id });
    return { organizationIds: isolation ? [] : null };
  }
}

/** Resolve and attach req.orgScope. Requires requireAuth to have run first. */
export async function resolveOrgScope(req: Request, _res: Response, next: NextFunction) {
  if (req.orgScope) return next(); // already resolved (global mount + router mount)
  if (!req.user) {
    req.orgScope = { organizationIds: null };
    return next();
  }
  req.orgScope = await computeOrgScope(req.user);
  next();
}

/**
 * Router-wide guard: register on any router whose routes carry a patient-id
 * param. For scoped users, every matching route resolves the patient once and
 * 404s (not 403 — no existence leakage) when the patient is outside their
 * orgs. Unscoped users and missing patients pass through so existing handlers
 * keep their own 404 semantics. Fails open on transient lookup errors — the
 * deny decision was already made at scope resolution.
 */
export function registerPatientParamScopeGuard(
  router: { param: (name: string, handler: (req: Request, res: Response, next: NextFunction, value: string) => void) => unknown },
  paramNames: string[] = ['patientId']
): void {
  for (const paramName of paramNames) {
    router.param(paramName, async (req, res, next, patientId) => {
      try {
        const scope = req.orgScope?.organizationIds;
        if (scope === null || scope === undefined) return next(); // unscoped
        const { patientRepository } = await import(
          '../../../../packages/storage/src/repositories/patient-repository'
        );
        const patient = await patientRepository.findById(patientId);
        if (!patient) return next();
        if (!patientVisibleInScope(req, patient)) {
          logger.info('Org scope denied patient access', {
            userId: req.user?.id,
            patientId,
          });
          res.status(404).json({ error: 'Patient not found' });
          return;
        }
        next();
      } catch (error) {
        logger.error('Patient scope guard failed; allowing request', error, { patientId });
        next();
      }
    });
  }
}

/**
 * Same guard for routers keyed by :transcriptId (reviews): resolves the
 * transcript's patient and 404s out-of-scope access for scoped users.
 */
export function registerTranscriptParamScopeGuard(
  router: { param: (name: string, handler: (req: Request, res: Response, next: NextFunction, value: string) => void) => unknown },
  paramName = 'transcriptId'
): void {
  router.param(paramName, async (req, res, next, transcriptId) => {
    try {
      const scope = req.orgScope?.organizationIds;
      if (scope === null || scope === undefined) return next();
      const { transcriptRepository } = await import(
        '../../../../packages/storage/src/repositories/transcript-repository'
      );
      const transcript = await transcriptRepository.findById(transcriptId);
      if (!transcript?.patientId) return next();
      const { patientRepository } = await import(
        '../../../../packages/storage/src/repositories/patient-repository'
      );
      const patient = await patientRepository.findById(transcript.patientId);
      if (!patient) return next();
      if (!patientVisibleInScope(req, patient)) {
        logger.info('Org scope denied transcript access', {
          userId: req.user?.id,
          transcriptId,
        });
        res.status(404).json({ error: 'Not found' });
        return;
      }
      next();
    } catch (error) {
      logger.error('Transcript scope guard failed; allowing request', error, { transcriptId });
      next();
    }
  });
}

/**
 * Is a patient row visible under this request's scope?
 * Unscoped → everything. Scoped → only patients in one of the user's orgs.
 */
export function patientVisibleInScope(
  req: Request,
  patient: { organizationId?: string | null } | null | undefined
): boolean {
  const scope = req.orgScope?.organizationIds;
  if (!scope) return true;
  if (!patient) return true; // let existing 404 handling decide
  return !!patient.organizationId && scope.includes(patient.organizationId);
}

/** Scope array for repository filters: undefined = unscoped, string[] = scoped. */
export function scopeOrgIds(req: Request): string[] | undefined {
  return req.orgScope?.organizationIds ?? undefined;
}

/**
 * May a user with this org scope write to this patient? Unscoped users: yes. A patient with
 * no org (legacy rows, and patients the create route stamped NULL): yes, as today. Otherwise
 * only a patient in one of the user's orgs. Stricter rules (patientVisibleInScope) still
 * govern reads and lists.
 */
export function patientWritableInScope(
  orgIds: string[] | null | undefined,
  patient: { organizationId?: string | null }
): boolean {
  if (!Array.isArray(orgIds)) return true;
  if (!patient.organizationId) return true;
  return orgIds.includes(patient.organizationId);
}
