/**
 * Consumer Heather API (Wave 1.1+). Mounted at /api/consumer.
 * Every route 503s unless FEATURE_CONSUMER_AGENT (same gate style as signup.ts).
 *
 * Phone-first funnel (the consumer-web steps map 1:1):
 *   POST /start      {firstName}                                → {ok}
 *   POST /handles    {firstName, handles[], freeText?}          → {ok}
 *   POST /phone      {firstName, handles[], freeText?, phone, tcpaAccepted} → texts a code
 *   POST /verify     {phone, code}                              → creates everything → {token, ...}
 *   GET  /availability                                          → {open, heatherNumber}
 * Authenticated (JWT from /verify):
 *   GET  /status
 *   POST /waitlist   {connector}
 *   POST /checkout   {plan}                                     (Wave 1.3)
 *   GET  /connections, GET /connections/google/auth,
 *   POST /connections/oura, DELETE /connections/:provider       (Wave 2)
 *   GET  /connections/google/callback (public, state-signed)    (Wave 2)
 *   GET  /goals, GET /metrics                                   (Wave 4/6)
 *
 * Phone verification doubles as TCPA proof-of-possession. Codes are HMAC'd,
 * 10-minute TTL, 5 attempts, resend-throttled. No PHI goes to Stripe.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { consumerVerificationRepository } from '../../../../packages/storage/src/repositories/consumer-verification-repository';
import {
  connectorWaitlistRepository,
  consumerConnectionRepository,
} from '../../../../packages/storage/src/repositories/consumer-connection-repository';
import { subscriptionRepository } from '../../../../packages/storage/src/repositories/subscription-repository';
import { agentGoalRepository } from '../../../../packages/storage/src/repositories/agent-goal-repository';
import { requireAuth } from '../middleware/auth';
import { createRateLimiter, publicLeadRateLimit } from '../middleware/rate-limit';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
  ConsumerSignupError,
  createConsumerAccount,
  findConsumerContextForUser,
  normalizeHandles,
} from '../lib/consumer-signup';
import { registerConsumerBillingRoutes } from './consumer-billing';
import { loadConsumerAgentMetrics } from '../metrics/consumer-agent-loader';
import { registerConsumerConnectionRoutes } from './consumer-connections';

const logger = createLogger('consumer-api');
export const consumerRoutes = express.Router();
const router = consumerRoutes;

/** Codes: 5 sends per phone per hour (on top of the IP limiter). */
const CODE_RESEND_WINDOW_MS = 60 * 60 * 1000;
const CODE_RESEND_MAX = 5;
const codeRateLimit = createRateLimiter({ name: 'consumer_code', max: 10, windowSeconds: 3600 });
const verifyRateLimit = createRateLimiter({ name: 'consumer_verify', max: 30, windowSeconds: 600 });

function clientIp(req: Request): string {
  return (req.ip || '').slice(0, 64);
}

function heatherNumber(): { e164: string | null; display: string | null } {
  const raw = process.env.CONSUMER_HEATHER_NUMBER || process.env.TWILIO_PHONE_FROM || '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10) return { e164: null, display: null };
  const e164 = digits.length === 10 ? `+1${digits}` : `+${digits}`;
  const local = digits.slice(-10);
  return { e164, display: `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}` };
}

// Feature gate for the whole router.
router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_CONSUMER_AGENT')) {
    res.status(503).json({ error: 'Heather is not taking new people yet' });
    return;
  }
  next();
});

/** GET /api/consumer/availability — reaching this means the flag is on. */
router.get('/availability', (_req: Request, res: Response) => {
  const number = heatherNumber();
  res.json({ open: true, heatherNumber: number.e164, heatherNumberDisplay: number.display });
});

/** POST /api/consumer/start {firstName} — validates + records intent (no state yet). */
router.post('/start', publicLeadRateLimit, (req: Request, res: Response) => {
  const firstName = typeof req.body?.firstName === 'string' ? req.body.firstName.trim() : '';
  if (!firstName || firstName.length > 80) {
    res.status(400).json({ error: 'Please tell Heather your first name' });
    return;
  }
  logger.info('Consumer funnel started', { nameLength: firstName.length });
  res.json({ ok: true, firstName });
});

/** POST /api/consumer/handles {firstName, handles[], freeText?} */
router.post('/handles', publicLeadRateLimit, (req: Request, res: Response) => {
  const handles = normalizeHandles(req.body?.handles);
  if (handles.length === 0) {
    res.status(400).json({ error: 'Pick at least one thing Heather should handle' });
    return;
  }
  res.json({ ok: true, handles });
});

/**
 * POST /api/consumer/phone {firstName, handles[], freeText?, phone, tcpaAccepted}
 * Texts a 6-digit code. The funnel answers ride on the verification row so
 * /verify can create the account without the client re-sending them.
 */
router.post('/phone', codeRateLimit, async (req: Request, res: Response) => {
  try {
    const { firstName, handles, freeText, phone, tcpaAccepted } = req.body ?? {};
    const name = typeof firstName === 'string' ? firstName.trim() : '';
    if (!name || name.length > 80) {
      res.status(400).json({ error: 'Please tell Heather your first name' });
      return;
    }
    if (!tcpaAccepted) {
      res.status(400).json({
        error: 'Please agree to receive texts from Heather at this number so she can reach you',
      });
      return;
    }
    const phoneResult = normalizePatientPhoneNumber(String(phone ?? ''));
    if (!phoneResult.ok) {
      res.status(400).json({ error: 'Please enter a valid US mobile number' });
      return;
    }
    const e164 = phoneResult.e164;

    const recent = await consumerVerificationRepository.countIssuedSince(
      e164,
      new Date(Date.now() - CODE_RESEND_WINDOW_MS)
    );
    if (recent >= CODE_RESEND_MAX) {
      res.status(429).json({ error: 'Too many codes sent to this number — try again in an hour' });
      return;
    }

    const { code } = await consumerVerificationRepository.issue({
      phone: e164,
      firstName: name,
      funnel: {
        handles: normalizeHandles(handles),
        freeText: typeof freeText === 'string' ? freeText.trim().slice(0, 500) : undefined,
      },
      ipAddress: clientIp(req),
    });

    let sent = false;
    try {
      const sms = createSMSClient();
      // demo-guard: n/a phone-verification code for a self-service consumer
      // signup — no patient row and no organization exists yet, and the number
      // is the one the person just typed into their own browser.
      await sms.sendSMSWithRetry({
        to: e164,
        body: `${code} is your Heather code. It expires in 10 minutes. If you didn't request this, ignore it.`,
      });
      sent = true;
    } catch (error) {
      // Local dev without Twilio: log the code so the funnel can still be exercised.
      logger.warn('Verification SMS not sent (Twilio not configured or failed)', {
        error: error instanceof Error ? error.message : String(error),
        devCode: process.env.NODE_ENV === 'production' ? undefined : code,
      });
    }

    res.json({ ok: true, expiresInSeconds: 600, sent });
  } catch (error) {
    logger.error('Consumer phone step failed', error);
    res.status(500).json({ error: 'Could not send a code. Please try again.' });
  }
});

/**
 * POST /api/consumer/verify {phone, code}
 * On success creates user + org + patient + consents + enrollment, sends the
 * welcome text and returns a JWT.
 */
router.post('/verify', verifyRateLimit, async (req: Request, res: Response) => {
  try {
    const { phone, code } = req.body ?? {};
    const phoneResult = normalizePatientPhoneNumber(String(phone ?? ''));
    if (!phoneResult.ok) {
      res.status(400).json({ error: 'Please enter a valid US mobile number' });
      return;
    }
    const codeStr = String(code ?? '').replace(/\D/g, '');
    if (codeStr.length !== 6) {
      res.status(400).json({ error: 'Enter the 6-digit code from the text' });
      return;
    }
    const e164 = phoneResult.e164;
    const outcome = await consumerVerificationRepository.verify(e164, codeStr);
    if (outcome.status !== 'ok') {
      const messages: Record<Exclude<typeof outcome.status, 'ok'>, string> = {
        no_code: 'We have no code for this number — request a new one',
        expired: 'That code expired — request a new one',
        too_many_attempts: 'Too many wrong tries — request a new code',
        wrong: 'That code is not right — check the text and try again',
      };
      res.status(400).json({
        error: messages[outcome.status],
        attemptsLeft: outcome.status === 'wrong' ? outcome.attemptsLeft : undefined,
      });
      return;
    }

    const funnel = (outcome.verification.funnel ?? {}) as { handles?: string[]; freeText?: string };
    let account;
    try {
      account = await createConsumerAccount({
        phone: e164,
        firstName: outcome.verification.firstName,
        handles: normalizeHandles(funnel.handles),
        freeText: funnel.freeText ?? null,
        ipAddress: clientIp(req),
      });
    } catch (error) {
      if (error instanceof ConsumerSignupError) {
        res.status(409).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
    await consumerVerificationRepository.consume(outcome.verification.id);

    res.status(account.created ? 201 : 200).json({
      token: account.token,
      patientId: account.patient.id,
      organizationId: account.organizationId,
      firstName: account.patient.firstName,
      created: account.created,
      welcomeSms: account.welcomeSms,
      enrollment: account.enrollment,
    });
  } catch (error) {
    logger.error('Consumer verify failed', error);
    res.status(500).json({ error: 'Could not finish signing you up. Please try again.' });
  }
});

// Google OAuth callback is public (state-signed) and must be mounted before requireAuth.
registerConsumerConnectionRoutes(router, { publicOnly: true });

// Everything below requires the JWT issued at /verify.
router.use(requireAuth);

/** Resolve the consumer patient for the JWT, or 404. */
export async function requireConsumerContext(req: Request, res: Response) {
  const ctx = await findConsumerContextForUser(req.user!.id);
  if (!ctx) {
    res.status(404).json({ error: 'No consumer account for this sign-in' });
    return null;
  }
  return ctx;
}

/** GET /api/consumer/status */
router.get('/status', async (req: Request, res: Response) => {
  try {
    const ctx = await requireConsumerContext(req, res);
    if (!ctx) return;
    const [connections, subscription, goals] = await Promise.all([
      consumerConnectionRepository.listSummariesByPatient(ctx.patient.id),
      subscriptionRepository.getByOrganizationId(ctx.organizationId),
      agentGoalRepository.findActiveByPatient(ctx.patient.id),
    ]);
    const number = heatherNumber();
    res.json({
      patient: { id: ctx.patient.id, firstName: ctx.patient.firstName, phone: ctx.patient.phone },
      organizationId: ctx.organizationId,
      connections,
      subscription: subscription
        ? { status: subscription.status, plan: subscription.plan, currentPeriodEnd: subscription.currentPeriodEnd }
        : null,
      goals: goals.map((g) => ({ id: g.id, kind: g.kind, goalText: g.goalText, status: g.status, updatedAt: g.statusUpdatedAt })),
      heatherNumber: number.e164,
      heatherNumberDisplay: number.display,
    });
  } catch (error) {
    logger.error('Consumer status failed', error);
    res.status(500).json({ error: 'Could not load your status' });
  }
});

/** POST /api/consumer/waitlist {connector} */
router.post('/waitlist', async (req: Request, res: Response) => {
  try {
    const ctx = await requireConsumerContext(req, res);
    if (!ctx) return;
    const connector = typeof req.body?.connector === 'string' ? req.body.connector.trim().toLowerCase() : '';
    if (!connector || connector.length > 40 || !/^[a-z0-9_]+$/.test(connector)) {
      res.status(400).json({ error: 'Unknown connector' });
      return;
    }
    const entry = await connectorWaitlistRepository.add(ctx.patient.id, connector);
    res.status(201).json({ ok: true, connector: entry?.connector ?? connector });
  } catch (error) {
    logger.error('Consumer waitlist failed', error);
    res.status(500).json({ error: 'Could not save that' });
  }
});

/** GET /api/consumer/goals — the person's own goals + actions (their audit trail). */
router.get('/goals', async (req: Request, res: Response) => {
  try {
    const ctx = await requireConsumerContext(req, res);
    if (!ctx) return;
    const goals = await agentGoalRepository.findByPatient(ctx.patient.id, { limit: 50 });
    res.json({
      goals: goals.map((g) => ({
        id: g.id,
        kind: g.kind,
        goalText: g.goalText,
        status: g.status,
        autonomyLevel: g.autonomyLevel,
        context: g.context,
        createdAt: g.createdAt,
        statusUpdatedAt: g.statusUpdatedAt,
        completedAt: g.completedAt,
      })),
    });
  } catch (error) {
    logger.error('Consumer goals failed', error);
    res.status(500).json({ error: 'Could not load your goals' });
  }
});

/**
 * GET /api/consumer/metrics?days=30 — the person's own autonomous-resolution
 * numbers (their goals only). Platform admins/developers may pass ?scope=all
 * (optionally &organizationId=) for the rollup.
 */
router.get('/metrics', async (req: Request, res: Response) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days ?? 30)));
    const periodEnd = new Date();
    const periodStart = new Date(periodEnd.getTime() - days * 86_400_000);
    const role = req.user?.role;
    const wantsAll = req.query.scope === 'all';
    if (wantsAll && (role === 'admin' || role === 'developer')) {
      const organizationId = typeof req.query.organizationId === 'string' ? req.query.organizationId : undefined;
      res.json(await loadConsumerAgentMetrics({ periodStart, periodEnd, organizationId }));
      return;
    }
    const ctx = await requireConsumerContext(req, res);
    if (!ctx) return;
    res.json(await loadConsumerAgentMetrics({ periodStart, periodEnd, patientId: ctx.patient.id }));
  } catch (error) {
    logger.error('Consumer metrics failed', error);
    res.status(500).json({ error: 'Could not compute metrics' });
  }
});

registerConsumerBillingRoutes(router);
registerConsumerConnectionRoutes(router, { publicOnly: false });
