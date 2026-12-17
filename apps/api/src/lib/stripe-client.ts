/**
 * Stripe client (dependency-free, P0 commercial foundations).
 *
 * Minimal REST + webhook-signature helper. Deliberately avoids the `stripe` npm
 * SDK so P0 adds zero dependencies to the deploy surface; swap to the official
 * SDK later if we outgrow this (the call sites are already SDK-shaped).
 *
 * SECURITY:
 * - Never put PHI in Stripe params or metadata. Allowed: org/user ids, emails,
 *   plan ids. Patient names, conditions, phone numbers stay in our DB.
 * - Webhook verification implements Stripe's scheme: HMAC-SHA256 over
 *   `${timestamp}.${rawBody}` with the endpoint secret, timing-safe compare,
 *   5-minute replay tolerance.
 */

import crypto from 'crypto';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('stripe-client');

const STRIPE_API_BASE = 'https://api.stripe.com';

export interface StripeEvent<T = Record<string, unknown>> {
    id: string;
    type: string;
    created: number;
    data: { object: T };
}

export function isStripeConfigured(): boolean {
    return Boolean(process.env.STRIPE_SECRET_KEY);
}

/** Flatten nested params into Stripe's form-encoded style (a[b][0][c]=v). */
function formEncode(params: Record<string, unknown>): string {
    const pairs: string[] = [];
    const walk = (value: unknown, keyPath: string): void => {
        if (value === undefined || value === null) return;
        if (Array.isArray(value)) {
            value.forEach((item, i) => walk(item, `${keyPath}[${i}]`));
        } else if (typeof value === 'object') {
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                walk(v, keyPath ? `${keyPath}[${k}]` : k);
            }
        } else {
            pairs.push(`${encodeURIComponent(keyPath)}=${encodeURIComponent(String(value))}`);
        }
    };
    for (const [k, v] of Object.entries(params)) walk(v, k);
    return pairs.join('&');
}

async function stripeRequest<T>(
    method: 'GET' | 'POST',
    path: string,
    params?: Record<string, unknown>
): Promise<T> {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
        throw new Error('STRIPE_SECRET_KEY is not configured');
    }

    const encoded = params ? formEncode(params) : '';
    const url =
        method === 'GET' && encoded ? `${STRIPE_API_BASE}${path}?${encoded}` : `${STRIPE_API_BASE}${path}`;

    const response = await fetch(url, {
        method,
        headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            // Pin an API version so behavior doesn't drift under us.
            'Stripe-Version': '2025-06-30.basil',
        },
        body: method === 'POST' ? encoded : undefined,
    });

    const json = (await response.json()) as T & { error?: { message?: string; type?: string } };
    if (!response.ok) {
        const message = json?.error?.message || `Stripe request failed (${response.status})`;
        logger.error('Stripe API error', new Error(message), { path, status: response.status });
        throw new Error(message);
    }
    return json;
}

/**
 * Create a Checkout Session for the B2C subscription funnel (P1 uses this).
 * `clientReferenceId` should be our organizationId — it round-trips through the
 * checkout.session.completed webhook so we can link the subscription to the tenant.
 */
export async function createCheckoutSession(opts: {
    priceId: string;
    customerEmail?: string;
    clientReferenceId: string;
    successUrl: string;
    cancelUrl: string;
    trialDays?: number;
    metadata?: Record<string, string>;
}): Promise<{ id: string; url: string }> {
    return stripeRequest('POST', '/v1/checkout/sessions', {
        mode: 'subscription',
        line_items: [{ price: opts.priceId, quantity: 1 }],
        client_reference_id: opts.clientReferenceId,
        customer_email: opts.customerEmail,
        success_url: opts.successUrl,
        cancel_url: opts.cancelUrl,
        allow_promotion_codes: true,
        subscription_data: opts.trialDays ? { trial_period_days: opts.trialDays } : undefined,
        metadata: opts.metadata,
    });
}

/** Customer Portal session so subscribers self-serve card/cancel/upgrade. */
export async function createBillingPortalSession(opts: {
    customerId: string;
    returnUrl: string;
}): Promise<{ id: string; url: string }> {
    return stripeRequest('POST', '/v1/billing_portal/sessions', {
        customer: opts.customerId,
        return_url: opts.returnUrl,
    });
}

export interface StripeSubscription {
    id: string;
    customer: string;
    status: string;
    cancel_at_period_end: boolean;
    current_period_end: number;
    items: { data: Array<{ price: { id: string } }> };
    metadata?: Record<string, string>;
}

export async function getSubscription(subscriptionId: string): Promise<StripeSubscription> {
    return stripeRequest('GET', `/v1/subscriptions/${subscriptionId}`);
}

/**
 * Verify a webhook payload against the `Stripe-Signature` header.
 * Returns the parsed event or throws (caller responds 400).
 */
export function verifyStripeWebhook(
    rawBody: Buffer | string,
    signatureHeader: string | undefined,
    endpointSecret: string,
    toleranceSeconds = 300
): StripeEvent {
    if (!signatureHeader) {
        throw new Error('Missing Stripe-Signature header');
    }

    const parts = signatureHeader.split(',').map((p) => p.trim());
    const timestamp = parts.find((p) => p.startsWith('t='))?.slice(2);
    const signatures = parts.filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
    if (!timestamp || signatures.length === 0) {
        throw new Error('Malformed Stripe-Signature header');
    }

    const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (!Number.isFinite(ageSeconds) || ageSeconds > toleranceSeconds) {
        throw new Error('Stripe webhook timestamp outside tolerance (possible replay)');
    }

    const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
    const expected = crypto
        .createHmac('sha256', endpointSecret)
        .update(`${timestamp}.${payload}`)
        .digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');

    const matches = signatures.some((sig) => {
        const sigBuf = Buffer.from(sig, 'hex');
        return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    });
    if (!matches) {
        throw new Error('Stripe webhook signature verification failed');
    }

    return JSON.parse(payload) as StripeEvent;
}

/** Map a Stripe price id to our plan id via env config. */
export function planFromPriceId(priceId: string | undefined): string | null {
    if (!priceId) return null;
    if (priceId === process.env.STRIPE_PRICE_INDIVIDUAL_MONTHLY) return 'individual_monthly';
    if (priceId === process.env.STRIPE_PRICE_INDIVIDUAL_ANNUAL) return 'individual_annual';
    // Consumer Heather tiers (test mode first). Same env-keyed mapping style.
    if (priceId === process.env.STRIPE_PRICE_CONSUMER_PRO) return 'consumer_pro';
    if (priceId === process.env.STRIPE_PRICE_CONSUMER_AUTOPILOT) return 'consumer_autopilot';
    return null;
}
