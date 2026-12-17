/**
 * Stripe Billing Webhook Routes (P0 commercial foundations)
 *
 * Mounted at /webhooks/stripe with express.raw() (see server.ts) because Stripe
 * signature verification requires the exact raw request body.
 *
 * Behavior:
 * - FEATURE_BILLING off → acknowledge with 200 and ignore (no webhooks should be
 *   configured yet; if one arrives, don't make Stripe retry-storm us).
 * - Signature verified against STRIPE_WEBHOOK_SECRET; failures → 400.
 * - Handled events sync the subscriptions table (idempotent upserts keyed on
 *   the Stripe subscription id). Unhandled event types → 200 { ignored }.
 * - No PHI flows through here: Stripe payloads contain emails/ids only.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
    verifyStripeWebhook,
    planFromPriceId,
    type StripeEvent,
    type StripeSubscription,
} from '../lib/stripe-client';
import { subscriptionRepository } from '../../../../packages/storage/src/repositories/subscription-repository';
import { autoEnrollIndividualPatient } from '../lib/individual-auto-enroll';
import { ensureConsumerEnrollmentForOrg } from './consumer-billing';

const logger = createLogger('billing-webhooks');

export const stripeWebhookRoutes = express.Router();

interface StripeCheckoutSession {
    id: string;
    customer: string | null;
    subscription: string | null;
    client_reference_id: string | null;
    metadata?: Record<string, string>;
}

interface StripeInvoice {
    id: string;
    subscription: string | null;
}

async function handleCheckoutCompleted(event: StripeEvent): Promise<void> {
    const session = event.data.object as unknown as StripeCheckoutSession;
    if (!session.subscription) {
        logger.warn('checkout.session.completed without subscription — ignoring', {
            sessionId: session.id,
        });
        return;
    }
    const organizationId = session.client_reference_id ?? session.metadata?.organizationId ?? null;
    await subscriptionRepository.upsertFromStripe({
        stripeSubscriptionId: session.subscription,
        stripeCustomerId: session.customer,
        // client_reference_id round-trips our organizationId from createCheckoutSession.
        organizationId,
        plan: session.metadata?.plan ?? null,
        status: 'active',
    });

    // Checkout done → enroll into the Individual Navigator protocol. Idempotent;
    // never throws; the every-minute executor then owns the first call.
    if (organizationId) {
        const enrollResult = await autoEnrollIndividualPatient(organizationId);
        logger.info('Auto-enroll after checkout', { organizationId, enrollResult });
        // Consumer Heather (dark unless FEATURE_CONSUMER_AGENT + a consumer plan):
        // sibling safety net; never changes the individual-navigator path above.
        if (isFeatureEnabled('FEATURE_CONSUMER_AGENT')) {
            const consumerResult = await ensureConsumerEnrollmentForOrg(
                organizationId,
                session.metadata?.plan ?? null
            );
            if (consumerResult !== 'skipped') {
                logger.info('Consumer enroll after checkout', { organizationId, consumerResult });
            }
        }
    }
}

async function handleSubscriptionUpdated(event: StripeEvent): Promise<void> {
    const sub = event.data.object as unknown as StripeSubscription;
    const updated = await subscriptionRepository.upsertFromStripe({
        stripeSubscriptionId: sub.id,
        stripeCustomerId: sub.customer,
        organizationId: sub.metadata?.organizationId ?? null,
        plan: planFromPriceId(sub.items?.data?.[0]?.price?.id),
        status: sub.status,
        currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000) : null,
        cancelAtPeriodEnd: sub.cancel_at_period_end,
    });

    // Safety net for enrollments the checkout event missed (e.g. webhook retry
    // ordering): trialing/active + linked org → ensure the patient is enrolled.
    if (updated.organizationId && (sub.status === 'trialing' || sub.status === 'active')) {
        const enrollResult = await autoEnrollIndividualPatient(updated.organizationId);
        if (enrollResult === 'enrolled') {
            logger.info('Auto-enroll via subscription update', {
                organizationId: updated.organizationId,
            });
        }
        if (isFeatureEnabled('FEATURE_CONSUMER_AGENT')) {
            const consumerResult = await ensureConsumerEnrollmentForOrg(updated.organizationId, updated.plan);
            if (consumerResult === 'enrolled') {
                logger.info('Consumer enroll via subscription update', {
                    organizationId: updated.organizationId,
                });
            }
        }
    }
}

async function handleSubscriptionDeleted(event: StripeEvent): Promise<void> {
    const sub = event.data.object as unknown as StripeSubscription;
    await subscriptionRepository.setStatusByStripeSubscriptionId(sub.id, 'canceled');
}

async function handleInvoicePaymentFailed(event: StripeEvent): Promise<void> {
    const invoice = event.data.object as unknown as StripeInvoice;
    if (!invoice.subscription) return;
    // Dunning policy (plan §4.4): past_due starts a 7-day grace window — calls
    // continue; enrollment pauses. Grace enforcement lands with the P1 scheduler check.
    await subscriptionRepository.setStatusByStripeSubscriptionId(invoice.subscription, 'past_due');
}

stripeWebhookRoutes.post('/', async (req: Request, res: Response) => {
    if (!isFeatureEnabled('FEATURE_BILLING')) {
        logger.warn('Stripe webhook received while FEATURE_BILLING is disabled — ignoring');
        res.status(200).json({ received: true, ignored: 'billing_disabled' });
        return;
    }

    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!endpointSecret) {
        logger.error('STRIPE_WEBHOOK_SECRET not configured', new Error('missing webhook secret'));
        res.status(500).json({ error: 'webhook secret not configured' });
        return;
    }

    if (!Buffer.isBuffer(req.body)) {
        // express.raw() must be mounted for this path BEFORE express.json (server.ts).
        logger.error(
            'Stripe webhook body is not a raw Buffer — check server.ts middleware order',
            new Error('non-raw body')
        );
        res.status(500).json({ error: 'server misconfiguration' });
        return;
    }

    let event: StripeEvent;
    try {
        event = verifyStripeWebhook(
            req.body,
            req.headers['stripe-signature'] as string | undefined,
            endpointSecret
        );
    } catch (error) {
        logger.warn('Stripe webhook signature rejected', {
            message: error instanceof Error ? error.message : String(error),
        });
        res.status(400).json({ error: 'invalid signature' });
        return;
    }

    try {
        switch (event.type) {
            case 'checkout.session.completed':
                await handleCheckoutCompleted(event);
                break;
            case 'customer.subscription.created':
            case 'customer.subscription.updated':
                await handleSubscriptionUpdated(event);
                break;
            case 'customer.subscription.deleted':
                await handleSubscriptionDeleted(event);
                break;
            case 'invoice.payment_failed':
                await handleInvoicePaymentFailed(event);
                break;
            default:
                logger.info('Stripe webhook ignored (unhandled type)', { type: event.type });
                res.status(200).json({ received: true, ignored: event.type });
                return;
        }
        logger.info('Stripe webhook processed', { type: event.type, eventId: event.id });
        res.status(200).json({ received: true });
    } catch (error) {
        // 500 → Stripe retries with backoff; upserts are idempotent so retries are safe.
        logger.error('Stripe webhook handler failed', error, { type: event.type });
        res.status(500).json({ error: 'handler failed' });
    }
});
