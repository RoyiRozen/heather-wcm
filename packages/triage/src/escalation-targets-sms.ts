/**
 * Escalation SMS to per-patient targets (family/caregiver routing, P0 foundations).
 *
 * Generalizes the clinician on-call page for the B2C Individual plan, where
 * escalations notify family seats + an optional self-provided clinician instead
 * of an org care team. Mirrors clinician-sms.ts semantics exactly:
 * - injectable sendSMS (same signature)
 * - never throws; returns a delivery summary (ClinicianNotificationResult shape)
 * - notificationStatusFromResult() works unchanged on the result
 *
 * NOT WIRED to the live escalation path in P0 (behavior-preserving). P1 wires it
 * behind FEATURE_FAMILY_ESCALATIONS with fallback to the clinician page.
 *
 * COPY REVIEW: all message bodies below require Dr. Daniels' sign-off before any
 * patient-family traffic (launch-gate item). Constraints: no directive medical
 * instructions, no diagnosis language, emergency variant reinforces 911.
 */

import { createLogger } from '../../common/src/logger';
import type { ClinicianNotificationResult } from './clinician-sms';

const logger = createLogger('escalation-targets-sms');

/** Decoupled from the storage row so this module stays DB-free (like clinician-sms). */
export interface EscalationTargetContact {
    kind: string; // family_seat | self_provided_clinician | org_care_team
    name?: string | null;
    phone: string;
    relationship?: string | null;
    minLevel?: string | null; // moderate | urgent | emergency
}

const LEVEL_RANK: Record<string, number> = { moderate: 0, urgent: 1, emergency: 2 };

/** Should this target be notified at this escalation level? */
export function targetApplies(target: EscalationTargetContact, level: string): boolean {
    const min = LEVEL_RANK[target.minLevel ?? 'moderate'] ?? 0;
    const lvl = LEVEL_RANK[level] ?? 0;
    return lvl >= min;
}

function tapToCallLink(phone: string): string {
    return phone.startsWith('+') ? `tel:${phone}` : `tel:+1${phone.replace(/\D/g, '')}`;
}

/**
 * Family-appropriate escalation body. Informs and asks them to check in;
 * never instructs medical action beyond what Heather already told the patient.
 */
export function buildFamilyEscalationSMSBody(opts: {
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
}): string {
    const { patientName, patientPhone, level, reason } = opts;
    const truncatedReason = reason.length > 200 ? reason.slice(0, 197) + '...' : reason;
    const callLink = tapToCallLink(patientPhone);

    let lead: string;
    if (level === 'emergency') {
        lead =
            `🚨 URGENT — Heather just spoke with ${patientName} and heard something that may need emergency care:\n` +
            `${truncatedReason}\n` +
            `Heather advised ${patientName} to call 911. Please check on them right away.`;
    } else if (level === 'urgent') {
        lead =
            `⚠️ Heather checked in with ${patientName} and flagged something that needs attention today:\n` +
            `${truncatedReason}\n` +
            `Please check in with them soon.`;
    } else {
        lead =
            `Heather checked in with ${patientName} and noticed something worth keeping an eye on:\n` +
            `${truncatedReason}\n` +
            `A check-in from you would help.`;
    }

    return (
        `${lead}\n` +
        `Tap to call ${patientName}: ${callLink}\n` +
        `— Heather by MedComm. Automated care alert, not medical advice.`
    );
}

/**
 * Clinician-contact variant (self-provided PCP/specialist): factual, concise,
 * mirrors the on-call page format but names who enrolled the patient.
 */
export function buildSelfProvidedClinicianSMSBody(opts: {
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
}): string {
    const truncatedReason = opts.reason.length > 200 ? opts.reason.slice(0, 197) + '...' : opts.reason;
    return (
        `🚨 ESCALATION — ${opts.patientName} (${opts.level})\n` +
        `${truncatedReason}\n` +
        `Patient is enrolled in Heather (MedComm) self-directed follow-up; you are listed as their clinician contact.\n` +
        `Tap to call patient: ${tapToCallLink(opts.patientPhone)}\n` +
        `— MedComm Care Companion`
    );
}

/**
 * Send an escalation SMS to the patient's configured targets (already
 * priority-ordered by the caller/repository). Same result semantics as
 * sendClinicianEscalationSMS so escalation.notificationStatus bookkeeping and
 * the 30-min dedup upstream stay identical.
 */
export async function sendEscalationSMSToTargets(opts: {
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
    targets: EscalationTargetContact[];
    sendSMS?: (to: string, body: string) => Promise<{ sid?: string }>;
}): Promise<ClinicianNotificationResult> {
    try {
        const applicable = opts.targets.filter((t) => targetApplies(t, opts.level));

        if (applicable.length === 0) {
            // Nothing configured at this level — nothing was dropped. Callers decide
            // whether to fall back to the on-call clinician page.
            return { attempted: 0, sent: 0, failed: 0 };
        }

        if (!opts.sendSMS) {
            logger.warn('Escalation target SMS not delivered (no SMS provider)', {
                targetCount: applicable.length,
                level: opts.level,
            });
            return { attempted: applicable.length, sent: 0, failed: applicable.length };
        }

        const results = await Promise.allSettled(
            applicable.map(async (target) => {
                const body =
                    target.kind === 'self_provided_clinician'
                        ? buildSelfProvidedClinicianSMSBody(opts)
                        : buildFamilyEscalationSMSBody(opts);
                // demo-guard: n/a injected sender seam — the demo dial guard is
                // applied where `sendSMS` is built (escalation-detector.ts).
                const result = await opts.sendSMS!(target.phone, body);
                logger.info('Escalation target SMS sent', {
                    kind: target.kind,
                    targetName: target.name || 'unnamed',
                    sid: result.sid,
                    level: opts.level,
                });
                return result;
            })
        );

        const failed = results.filter((r) => r.status === 'rejected').length;
        if (failed > 0) {
            logger.warn('Some escalation target SMS failed', {
                total: applicable.length,
                failed,
            });
        }
        return { attempted: applicable.length, sent: applicable.length - failed, failed };
    } catch (error) {
        logger.error('Failed to send escalation target SMS', error);
        return { attempted: 0, sent: 0, failed: 1 };
    }
}
