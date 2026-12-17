/**
 * GET /api/runtime-capabilities
 *
 * What this deployment can do, for the dashboard (WCM AWS package D). Today
 * one answer: whether calls and texts are on. With TELEPHONY=off (wcm-pilot)
 * the dashboard greys out Call and Message with the same sentence. Any
 * signed-in user. No setting value is returned, only the mode.
 */
import express, { type Request, type Response } from 'express';
import { TELEPHONY_OFF_MESSAGE, resolveTelephonyMode } from '../../../../packages/common/src/telephony-mode';
import { requireAuth } from '../middleware/auth';

const router = express.Router();

export function runtimeCapabilitiesHandler(_req: Request, res: Response): void {
  const telephony = resolveTelephonyMode();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    telephony,
    telephonyOffMessage: telephony === 'off' ? TELEPHONY_OFF_MESSAGE : null,
  });
}

router.get('/', requireAuth, runtimeCapabilitiesHandler);

export { router as runtimeCapabilitiesRoutes };
