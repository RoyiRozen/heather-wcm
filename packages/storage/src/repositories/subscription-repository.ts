/**
 * Subscription Repository (P0 commercial foundations)
 * Stripe-synced plan state + entitlement caps per organization.
 */

import { eq } from 'drizzle-orm';
import { db } from '../db';
import { subscriptions, type Subscription } from '../schema';
import { entitlementsForPlan } from '../../../common/src/plans';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('subscription-repository');

export interface StripeSubscriptionSync {
    stripeSubscriptionId: string;
    stripeCustomerId?: string | null;
    organizationId?: string | null;
    plan?: string | null;
    status: string;
    currentPeriodEnd?: Date | null;
    cancelAtPeriodEnd?: boolean;
}

class SubscriptionRepository {
    async getByOrganizationId(organizationId: string): Promise<Subscription | null> {
        const rows = await db
            .select()
            .from(subscriptions)
            .where(eq(subscriptions.organizationId, organizationId))
            .limit(1);
        return rows[0] ?? null;
    }

    async getByStripeSubscriptionId(stripeSubscriptionId: string): Promise<Subscription | null> {
        const rows = await db
            .select()
            .from(subscriptions)
            .where(eq(subscriptions.stripeSubscriptionId, stripeSubscriptionId))
            .limit(1);
        return rows[0] ?? null;
    }

    /**
     * Idempotent sync from a Stripe webhook. Keyed on stripeSubscriptionId.
     * Entitlement caps are derived from the plan catalog (packages/common/src/plans.ts)
     * so a plan change updates caps atomically with status.
     */
    async upsertFromStripe(sync: StripeSubscriptionSync): Promise<Subscription> {
        const existing = await this.getByStripeSubscriptionId(sync.stripeSubscriptionId);
        const plan = sync.plan ?? existing?.plan ?? 'individual_monthly';
        const caps = entitlementsForPlan(plan);

        const values = {
            stripeCustomerId: sync.stripeCustomerId ?? existing?.stripeCustomerId ?? null,
            organizationId: sync.organizationId ?? existing?.organizationId ?? null,
            plan,
            status: sync.status,
            seatLimit: caps.seatLimit,
            patientLimit: caps.patientLimit,
            voiceMinutesCap: caps.voiceMinutesCap,
            currentPeriodEnd: sync.currentPeriodEnd ?? existing?.currentPeriodEnd ?? null,
            cancelAtPeriodEnd: sync.cancelAtPeriodEnd ?? existing?.cancelAtPeriodEnd ?? false,
            updatedAt: new Date(),
        };

        if (existing) {
            const rows = await db
                .update(subscriptions)
                .set(values)
                .where(eq(subscriptions.id, existing.id))
                .returning();
            logger.info('Subscription updated from Stripe', {
                stripeSubscriptionId: sync.stripeSubscriptionId,
                status: sync.status,
                plan,
            });
            return rows[0];
        }

        const rows = await db
            .insert(subscriptions)
            .values({ ...values, stripeSubscriptionId: sync.stripeSubscriptionId })
            .returning();
        logger.info('Subscription created from Stripe', {
            stripeSubscriptionId: sync.stripeSubscriptionId,
            status: sync.status,
            plan,
        });
        return rows[0];
    }

    async setStatusByStripeSubscriptionId(
        stripeSubscriptionId: string,
        status: string
    ): Promise<void> {
        await db
            .update(subscriptions)
            .set({ status, updatedAt: new Date() })
            .where(eq(subscriptions.stripeSubscriptionId, stripeSubscriptionId));
        logger.info('Subscription status set', { stripeSubscriptionId, status });
    }
}

export const subscriptionRepository = new SubscriptionRepository();
