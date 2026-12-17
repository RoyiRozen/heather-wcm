/**
 * Consumer Heather billing (Wave 1.3): Stripe Checkout for the two consumer
 * tiers, plus the webhook-side enrollment safety net.
 *
 * Mirrors signup.ts /checkout: client_reference_id = organizationId, no PHI in
 * Stripe metadata, 7-day trial, test-mode keys unblock local dev. Reuses
 * stripe-client.ts as-is. Everything is behind FEATURE_CONSUMER_AGENT via the
 * parent router's gate; FEATURE_BILLING gates webhook processing (unchanged).
 */

import type { Request, Response, Router } from 'express';
import type {} from '../middleware/auth'; // Include the authenticated Express request type in isolated builds.
import { createLogger } from '../../../../packages/common/src/logger';
import { isConsumerPlan } from '../../../../packages/common/src/plans';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { subscriptionRepository } from '../../../../packages/storage/src/repositories/subscription-repository';
import { isConsumerPatient } from '../../../../packages/storage/src/lib/consumer-patient';
import { createCheckoutSession, isStripeConfigured } from '../lib/stripe-client';
import { enrollConsumerPatient, findConsumerContextForUser } from '../lib/consumer-signup';
import type { AgentAutonomyLevel } from '../../../../packages/storage/src/db';

const logger = createLogger('consumer-billing');

export type ConsumerPlan = 'consumer_pro' | 'consumer_autopilot';

export function consumerPriceIdForPlan(plan: ConsumerPlan): string | undefined {
  return plan === 'consumer_autopilot'
    ? process.env.STRIPE_PRICE_CONSUMER_AUTOPILOT
    : process.env.STRIPE_PRICE_CONSUMER_PRO;
}

export function consumerWebBaseUrl(): string {
  return (
    process.env.CONSUMER_WEB_URL ||
    process.env.DASHBOARD_BASE_URL ||
    process.env.BASE_URL ||
    'http://localhost:5174'
  );
}

/**
 * Autonomy level new goals get for an org, from its subscription plan.
 * Autopilot tier → 'autopilot' (recorded on the goal; the approve-irreversible
 * gate still applies in v1 — see consumer-goal-state / orchestrator).
 */
export async function consumerAutonomyForOrg(organizationId: string | null | undefined): Promise<AgentAutonomyLevel> {
  if (!organizationId) return 'approve_irreversible';
  try {
    const sub = await subscriptionRepository.getByOrganizationId(organizationId);
    if (sub && sub.plan === 'consumer_autopilot' && (sub.status === 'active' || sub.status === 'trialing')) {
      return 'autopilot';
    }
  } catch (error) {
    logger.warn('consumerAutonomyForOrg lookup failed', {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return 'approve_irreversible';
}

/**
 * Stripe webhook safety net (called from billing.ts): a consumer plan became
 * active/trialing for an org → make sure its consumer patient is enrolled.
 * Never throws; never touches non-consumer orgs.
 */
export async function ensureConsumerEnrollmentForOrg(
  organizationId: string,
  plan: string | null | undefined
): Promise<'enrolled' | 'already_active' | 'skipped' | 'failed'> {
  if (!isConsumerPlan(plan)) return 'skipped';
  try {
    const patient = await patientRepository.findByOrganizationId(organizationId);
    if (!patient || !isConsumerPatient(patient)) return 'skipped';
    const result = await enrollConsumerPatient(patient, { triggerSource: 'consumer_subscription_activation' });
    return result === 'enrolled' ? 'enrolled' : result === 'already_active' ? 'already_active' : 'failed';
  } catch (error) {
    logger.error('ensureConsumerEnrollmentForOrg failed', error, { organizationId });
    return 'failed';
  }
}

export function registerConsumerBillingRoutes(router: Router): void {
  /**
   * POST /api/consumer/checkout {plan: 'consumer_pro' | 'consumer_autopilot'} → {url}
   */
  router.post('/checkout', async (req: Request, res: Response) => {
    try {
      if (!isStripeConfigured()) {
        res.status(503).json({ error: 'Billing is not configured yet' });
        return;
      }
      const plan: ConsumerPlan = req.body?.plan === 'consumer_autopilot' ? 'consumer_autopilot' : 'consumer_pro';
      const priceId = consumerPriceIdForPlan(plan);
      if (!priceId) {
        res.status(503).json({ error: 'Billing is not configured yet' });
        return;
      }
      const ctx = await findConsumerContextForUser(req.user!.id);
      if (!ctx) {
        res.status(404).json({ error: 'No consumer account for this sign-in' });
        return;
      }
      const base = consumerWebBaseUrl();
      const session = await createCheckoutSession({
        priceId,
        clientReferenceId: ctx.organizationId,
        successUrl: `${base}/?step=text&checkout=success`,
        cancelUrl: `${base}/?step=plan&checkout=cancelled`,
        trialDays: 7,
        metadata: { organizationId: ctx.organizationId, plan, product: 'consumer' },
      });
      logger.info('Consumer checkout session created', { organizationId: ctx.organizationId, plan });
      res.json({ url: session.url });
    } catch (error) {
      logger.error('Consumer checkout failed', error);
      res.status(500).json({ error: 'Could not start checkout. Please try again.' });
    }
  });
}
