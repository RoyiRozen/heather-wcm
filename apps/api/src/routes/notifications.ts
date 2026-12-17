/**
 * Durable dashboard notifications (Protocol step 8 — Review & feedback).
 *
 * GET  /api/notifications          — pings addressed to the caller's role
 * POST /api/notifications/:id/read — mark one read
 * POST /api/notifications/read-all — mark everything read
 *
 * Complements (does not replace) the live WS events + short poll buffer:
 * this is what a developer sees when they log in the next morning.
 */
import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import {
  dashboardNotificationRepository,
} from '../../../../packages/storage/src/repositories/dashboard-notification-repository';

const logger = createLogger('notifications-routes');
export const notificationRoutes = Router();

notificationRoutes.use(requireAuth);
// Care-team notifications name patients; a scoped user only sees their own orgs'.
notificationRoutes.use(resolveOrgScope);

notificationRoutes.get('/', async (req: Request, res: Response) => {
  try {
    const role = req.user?.role ?? '';
    const userId = req.user?.id ?? '';
    const rows = await dashboardNotificationRepository.listForRole(role, {
      limit: 30,
      organizationIds: scopeOrgIds(req),
    });
    res.json({
      notifications: rows.map((row) => ({
        id: row.id,
        type: row.type,
        title: row.title,
        body: row.body,
        link: row.link,
        actorName: row.actorName,
        createdAt: row.createdAt,
        read: Array.isArray(row.readByUserIds) && (row.readByUserIds as string[]).includes(userId),
      })),
    });
  } catch (error) {
    logger.error('Failed to list notifications', error);
    res.status(500).json({ error: 'Failed to list notifications' });
  }
});

notificationRoutes.post('/:id/read', async (req: Request, res: Response) => {
  try {
    await dashboardNotificationRepository.markRead(req.params.id, req.user?.id ?? '');
    res.json({ ok: true });
  } catch (error) {
    logger.error('Failed to mark notification read', error);
    res.status(500).json({ error: 'Failed to mark read' });
  }
});

notificationRoutes.post('/read-all', async (req: Request, res: Response) => {
  try {
    await dashboardNotificationRepository.markAllRead(req.user?.role ?? '', req.user?.id ?? '');
    res.json({ ok: true });
  } catch (error) {
    logger.error('Failed to mark notifications read', error);
    res.status(500).json({ error: 'Failed to mark read' });
  }
});
