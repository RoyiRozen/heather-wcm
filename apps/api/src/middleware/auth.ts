/**
 * Authentication Middleware
 * Protects routes that require authentication
 */

import type { Request, Response, NextFunction } from 'express';
import { verifyToken, extractTokenFromHeader } from '../../../../packages/common/src/auth';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  isApiRouteAllowedForClinicalReviewer,
  isClinicalReviewerRole,
} from '../lib/clinical-reviewer-access';
import { computeOrgScope } from './org-scope';

const logger = createLogger('auth-middleware');

// Extend Express Request to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        role: string;
        name: string;
        professionalRole?: string | null;
        /** ED pilot lane this user staffs: 'ctp' | 'ed' | null (null = unscoped). */
        department?: string | null;
      };
    }
  }
}

/**
 * Middleware to require authentication
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = extractTokenFromHeader(req.headers.authorization);

    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const payload = verifyToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    // Verify user still exists
    const user = await userRepository.findById(payload.userId);
    if (!user) {
      res.status(401).json({ error: 'User not found' });
      return;
    }

    // Attach user to request
    req.user = {
      id: user.id,
      email: user.email,
      role: user.role || 'case_manager',
      name: user.name,
      professionalRole: user.professionalRole,
      department: user.department ?? null,
    };

    // Clinical Studio reviewers (CS5) are hard-allowlisted to the studio +
    // auth plumbing. Enforced here, not per-route, so every existing and
    // FUTURE route rejects the role by default — a reviewer can never reach
    // a real-patient PHI surface.
    if (
      isClinicalReviewerRole(req.user.role) &&
      !isApiRouteAllowedForClinicalReviewer(req.originalUrl || req.path)
    ) {
      res.status(403).json({ error: 'Clinical Studio access only' });
      return;
    }

    // Org isolation (doc 12): every authenticated request carries its org
    // scope. Platform roles (admin/developer) skip the membership query and
    // stay unscoped; per-router resolveOrgScope mounts become no-ops.
    req.orgScope = await computeOrgScope(req.user);

    next();
  } catch (error) {
    logger.error('Authentication error', error);
    res.status(401).json({ error: 'Authentication failed' });
  }
}

/**
 * Middleware to require clinical-staff roles (admin / case_manager).
 *
 * Added with the B2C plan (P1): self-serve signup creates 'patient'/'caregiver'
 * accounts, which must never reach clinician surfaces like the patient list.
 * Staff behavior is unchanged (legacy users default to case_manager upstream).
 * B2C users get their own org-scoped endpoints under /api/signup (and later
 * /api/member). NOTE for Rishabh: dashboard.ts routes should get the same
 * guard in the authz audit.
 */
/**
 * Security review 2026-11-16: the one role rule for live-call and live-update
 * surfaces (voice routes, /ws/dashboard): the clinical staff of
 * requireClinicalStaff plus the developer roles that run the Patient Test Lab.
 */
export const CARE_TEAM_OR_DEVELOPER_ROLES: ReadonlySet<string> = new Set(['admin', 'case_manager', 'developer', 'dev']);

export function isCareTeamOrDeveloperRole(role: string | null | undefined): boolean {
  return CARE_TEAM_OR_DEVELOPER_ROLES.has(role || 'case_manager');
}

/** Middleware form of isCareTeamOrDeveloperRole (after requireAuth). */
export function requireCareTeamOrDeveloper(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (!isCareTeamOrDeveloperRole(req.user.role)) {
    res.status(403).json({ error: 'Care-team access required' });
    return;
  }
  next();
}

export function requireClinicalStaff(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (req.user.role !== 'admin' && req.user.role !== 'case_manager') {
    res.status(403).json({ error: 'Care-team access required' });
    return;
  }

  next();
}

/**
 * Middleware to require admin role
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (req.user.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }

  next();
}

/**
 * Middleware to require product-review access.
 *
 * Conversation review is QA/research over completed interactions, not live
 * escalation handling. Admins retain access; clinicians/reviewers get a narrow
 * role that can be granted without exposing admin user-management surfaces.
 */
export function requireReviewAccess(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (req.user.role !== 'admin' && req.user.role !== 'reviewer' && req.user.role !== 'developer') {
    res.status(403).json({ error: 'Review access required' });
    return;
  }

  next();
}

/** Recording playback contains PHI and is available only to care-team and QA roles. */
export function requireRecordingAccess(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (!['admin', 'case_manager', 'reviewer', 'developer'].includes(req.user.role)) {
    res.status(403).json({ error: 'Recording access required' });
    return;
  }
  next();
}

/**
 * Middleware to require developer access (prompt-revision approval, dev pings).
 * Developers are the engineering on-call for clinician feedback — currently
 * Royi and Rishabh. Admins retain access so nothing is ever unreachable.
 */
export function requireDeveloperAccess(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (req.user.role !== 'admin' && req.user.role !== 'developer') {
    res.status(403).json({ error: 'Developer access required' });
    return;
  }

  next();
}

/**
 * Optional auth - attaches user if token is valid, but doesn't require it
 */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = extractTokenFromHeader(req.headers.authorization);

    if (token) {
      const payload = verifyToken(token);
      if (payload) {
        const user = await userRepository.findById(payload.userId);
        if (user) {
          req.user = {
            id: user.id,
            email: user.email,
            role: user.role || 'case_manager',
            name: user.name,
            professionalRole: user.professionalRole,
            department: user.department ?? null,
          };
        }
      }
    }

    next();
  } catch (error) {
    // Continue without auth if there's an error
    next();
  }
}
