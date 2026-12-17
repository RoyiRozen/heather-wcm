/**
 * The ONE guarded sender for clinician escalation pages (ED session fix plan
 * P1-4, 2026-09-28).
 *
 * Moved verbatim out of `processEscalationToolCall` (escalation-detector.ts)
 * so the SLA sweep's re-pages (escalation-sla.ts, legacy AND cadence V2) use
 * the exact same sender as the original page. Before this, the sweep called
 * `notifyEscalationContacts` with no `sendSMS`, so every re-page was recorded
 * as "no SMS provider" and `failed` — nothing ever went out.
 *
 * What the sender does, per recipient:
 *   1. Demo-org dial guard (`assertAutomatedContactAllowedForSafetyPath`):
 *      bounded to 300 ms and resolving to ALLOW on timeout/error, so a slow
 *      database can never delay or drop a page. It only ever refuses a
 *      POSITIVELY-demo org whose staff number is not allowlisted. A refusal
 *      throws, and every caller of this seam already counts a thrown send as
 *      a failed recipient (notificationStatus semantics unchanged).
 *   2. `smsClient.sendSMSWithRetry` (retry with backoff — never bare sendSMS).
 *
 * Returns `undefined` when no SMS provider is configured (Twilio env missing),
 * which callers already treat as "no SMS provider" → failed page. Never throws.
 */

import { createLogger } from '../../common/src/logger';
import { isTelephonyOff } from '../../common/src/telephony-mode';

const defaultLogger = createLogger('clinician-page-sender');

export type ClinicianPageSendFn = (to: string, body: string) => Promise<{ sid?: string }>;

export interface ClinicianPageSenderContext {
    /** The escalation's patient (the demo guard resolves the org from it when needed). */
    patientId: string | null | undefined;
    /** The patient's organization, when already loaded (saves the guard a lookup). */
    organizationId?: string | null;
    /** For log lines only. */
    escalationId?: string | null;
    /** The caller's logger, so existing log lines keep their original context. */
    logger?: { warn(message: string, data?: Record<string, unknown>): void };
}

export async function buildGuardedClinicianPageSender(
    ctx: ClinicianPageSenderContext
): Promise<ClinicianPageSendFn | undefined> {
    const log = ctx.logger ?? defaultLogger;
    // Phone off (TELEPHONY=off, wcm-pilot): no text page can go out. Callers
    // record the page as failed, which the alert card shows.
    if (isTelephonyOff()) {
        log.warn('Escalation page not sent: calls and texts are off for this site', {
            escalationId: ctx.escalationId,
            reason: 'telephony_off',
        });
        return undefined;
    }
    try {
        const { createSMSClient } = await import('../../transport/src/sms-client');
        const { assertAutomatedContactAllowedForSafetyPath } = await import(
            '../../storage/src/lib/outbound-dial-target'
        );
        const smsClient = createSMSClient();
        return async (to: string, body: string) => {
            // Demo-org dial guard: a clinician page is not patient outreach, but
            // for the `demo` organization the staff number must be allowlisted too.
            // Throwing here is deliberate and safe: every caller of this seam
            // already catches a send failure and records the existing
            // failed/blocked delivery status — dedup and notificationStatus
            // semantics are untouched.
            //
            // SAFETY PATH: bounded to 300 ms and resolving to ALLOW on timeout, so
            // a slow database can never delay or drop a page. The guard itself
            // only ever refuses a POSITIVELY-demo org (see outbound-dial-target).
            const guard = await assertAutomatedContactAllowedForSafetyPath({
                patientId: ctx.patientId,
                organizationId: ctx.organizationId,
                to,
            });
            if (!guard.allowed) {
                log.warn('Escalation SMS blocked by the demo dial guard', {
                    patientId: ctx.patientId,
                    escalationId: ctx.escalationId,
                    reason: guard.reason,
                });
                throw new Error(`demo_dial_guard:${guard.reason}`);
            }
            const result = await smsClient.sendSMSWithRetry({ to, body });
            return { sid: result.sid };
        };
    } catch {
        log.warn('SMS client not available for escalation notification');
        return undefined;
    }
}
