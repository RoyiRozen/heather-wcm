/**
 * GET /api/admin/setting-check
 *
 * Settings whose name is wrong and which the server therefore ignores (see
 * lib/setting-name-check.ts). Admin only. Names only, never a value.
 */
import express, { type Request, type Response } from 'express';
import { checkSettingNames, settingNameBanner } from '../lib/setting-name-check';
import { requireAdmin, requireAuth } from '../middleware/auth';

const router = express.Router();

export function settingCheckHandler(_req: Request, res: Response): void {
  const problems = checkSettingNames();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: problems.length === 0,
    banner: settingNameBanner(problems),
    problems: problems.map((p) => ({ name: p.shown, problem: p.problem, looksLike: p.looksLike, message: p.message })),
  });
}

router.get('/', requireAuth, requireAdmin, settingCheckHandler);

export { router as adminSettingCheckRoutes };
