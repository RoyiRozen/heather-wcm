/**
 * "Study wrap-up" list (ED pilot program 2026-10-16, PLAN 6.6.10, D14).
 *
 *   GET /api/study-wrap-up/status -> { enabled } (ED_SAFETY_OPS; the nav tab)
 *   GET /api/study-wrap-up        -> { items } open study_wrap_up tasks, newest
 *                                    first, org-scoped, with the patient's name
 * The RA marks one done with the existing PATCH /api/pending-items/:id/complete.
 * Clinical staff only. Logs counts only.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { isEdSafetyOpsEnabled } from '../../../../packages/triage/src/ed-pilot/settings';

const logger = createLogger('study-wrap-up-routes');
const router = express.Router();

export interface StudyWrapUpListItem {
  id: string;
  patientId: string;
  patientName: string;
  description: string;
  status: string;
  createdAt: string;
  dueDate: string | null;
}

export async function getStudyWrapUpStatusHandler(_req: Request, res: Response): Promise<void> {
  res.json({ enabled: isEdSafetyOpsEnabled() });
}

export async function listStudyWrapUpHandler(req: Request, res: Response): Promise<void> {
  try {
    if (!isEdSafetyOpsEnabled()) {
      res.json({ items: [] });
      return;
    }
    const open = (await pendingItemRepository.openItems({ organizationIds: scopeOrgIds(req) })).filter(
      (i) => i.itemType === 'study_wrap_up'
    );
    const patients = await patientRepository.findByIds(open.map((i) => i.patientId));
    const items: StudyWrapUpListItem[] = open.map((i) => {
      const p = patients.get(i.patientId);
      return {
        id: i.id,
        patientId: i.patientId,
        patientName: p ? [p.firstName, p.lastName].filter(Boolean).join(' ') || 'Patient' : 'Patient',
        description: i.description,
        status: i.status,
        createdAt: new Date(i.createdAt).toISOString(),
        dueDate: i.dueDate ? String(i.dueDate) : null,
      };
    });
    logger.info('Study wrap-up list read', { count: items.length });
    res.json({ items });
  } catch (error) {
    logger.error('Failed to list study wrap-up tasks', error);
    res.status(500).json({ error: 'Failed to load the study wrap-up list' });
  }
}

router.get('/status', requireAuth, getStudyWrapUpStatusHandler);
router.get('/', requireAuth, requireClinicalStaff, resolveOrgScope, listStudyWrapUpHandler);

export { router as studyWrapUpRoutes };
