/**
 * Partner webhook dispatch (PACE integration, e.g. IntusCare).
 *
 * Fire-and-forget, HMAC-signed JSON POSTs to a per-org endpoint so the partner
 * system gets machine-readable confirmations (enrollment accepted, patient
 * updated) without polling. Configuration lives in systemSettings — no schema
 * change, provisioned by scripts/provision-pace-org.ts:
 *
 *   partner_webhook_url:<orgId>     — HTTPS endpoint (absent = webhooks off)
 *   partner_webhook_secret:<orgId>  — shared secret for the HMAC signature
 *
 * Signature: `X-MedComm-Signature: sha256=<hex hmac of raw body>` — partner
 * verifies with the shared secret. Payloads carry patient ids and enrollment
 * status, never clinical content (keep PHI out of webhook bodies; the partner
 * fetches details through authenticated APIs if needed).
 *
 * Never throws; failures are logged and reported in the returned summary.
 */

import { createHmac } from 'node:crypto';
import { createLogger } from '../../../../packages/common/src/logger';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';

const logger = createLogger('partner-webhook');

const WEBHOOK_TIMEOUT_MS = 10_000;

export function partnerWebhookUrlKey(orgId: string): string {
  return `partner_webhook_url:${orgId}`;
}
export function partnerWebhookSecretKey(orgId: string): string {
  return `partner_webhook_secret:${orgId}`;
}

export type PartnerWebhookEvent =
  | 'enrollment.batch_completed'
  | 'enrollment.patient_updated';

export interface PartnerWebhookDelivery {
  configured: boolean;
  delivered: boolean;
  status?: number;
}

/** Sign a raw JSON body with the org's shared secret. Exported for tests. */
export function signPartnerWebhookBody(secret: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

/**
 * POST an event to the org's configured partner webhook. No-op (configured:
 * false) when the org has no webhook URL set.
 */
export async function sendPartnerWebhook(
  organizationId: string,
  event: PartnerWebhookEvent,
  payload: Record<string, unknown>
): Promise<PartnerWebhookDelivery> {
  try {
    const url = await systemSettingsRepository.get(partnerWebhookUrlKey(organizationId));
    if (!url) return { configured: false, delivered: false };

    const secret =
      (await systemSettingsRepository.get(partnerWebhookSecretKey(organizationId))) ?? '';

    const body = JSON.stringify({
      event,
      organizationId,
      occurredAt: new Date().toISOString(),
      data: payload,
    });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-MedComm-Event': event,
    };
    if (secret) {
      headers['X-MedComm-Signature'] = signPartnerWebhookBody(secret, body);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      const delivered = response.ok;
      if (!delivered) {
        logger.warn('Partner webhook non-2xx response', {
          organizationId,
          event,
          status: response.status,
        });
      }
      return { configured: true, delivered, status: response.status };
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    logger.error('Partner webhook delivery failed', error, { organizationId, event });
    return { configured: true, delivered: false };
  }
}
