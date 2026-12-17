/**
 * GET /api/ops/deploy-readiness
 *
 * "Is this a safe moment to deploy?" Counts only: live calls in this process,
 * touchpoints due in the next ten minutes, calls already dialed. See
 * lib/deploy-readiness.ts for the rules and `npm run deploy:check` for the
 * caller.
 *
 * Who may ask: a signed-in admin, or an operator script that sends the cron
 * secret as `Authorization: Bearer <CRON_SECRET>`. The secret is read from the
 * header only, never from the query string (URLs end up in logs).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { isOutreachOnHold } from '../../../../packages/storage/src/lib/outreach-hold';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import {
  DEPLOY_READINESS_WINDOW_MINUTES,
  evaluateDeployReadiness,
  readLiveCalls,
  type DueSoonCounts,
} from '../lib/deploy-readiness';
import { requireAdmin, requireAuth } from '../middleware/auth';

const logger = createLogger('deploy-readiness');
const router = express.Router();

function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** True when the request carries the configured cron secret as a Bearer token. */
export function hasOperatorSecret(req: Pick<Request, 'headers'>): boolean {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) return false;
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const provided = header.slice('Bearer '.length).trim();
  return provided.length > 0 && sameSecret(provided, expected);
}

/** Operator secret, else a signed-in admin. */
export function requireOperatorOrAdmin(req: Request, res: Response, next: NextFunction): void {
  if (hasOperatorSecret(req)) {
    next();
    return;
  }
  void requireAuth(req, res, () => requireAdmin(req, res, next));
}

export async function deployReadinessHandler(_req: Request, res: Response): Promise<void> {
  const now = new Date();
  const live = readLiveCalls();

  let due: DueSoonCounts | null = null;
  try {
    due = await patientProtocolRepository.countTouchpointsDueSoon(now, DEPLOY_READINESS_WINDOW_MINUTES * 60_000);
  } catch (error) {
    logger.warn('Deploy readiness: schedule read failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  let outreachOnHold: boolean | null = null;
  try {
    outreachOnHold = await isOutreachOnHold();
  } catch {
    outreachOnHold = null;
  }

  const { verdict, reasons } = evaluateDeployReadiness({ live, due, outreachOnHold });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    verdict,
    reasons,
    checkedAt: now.toISOString(),
    windowMinutes: DEPLOY_READINESS_WINDOW_MINUTES,
    liveCalls: live,
    schedule: due
      ? {
          dueSoon: due.dueSoon,
          inFlight: due.inFlight,
          nextDueAt: due.nextDueAt ? due.nextDueAt.toISOString() : null,
        }
      : null,
    outreachOnHold,
    commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) || process.env.GIT_COMMIT?.slice(0, 7) || 'unknown',
  });
}

router.get('/', requireOperatorOrAdmin, deployReadinessHandler);

export { router as deployReadinessRoutes };
