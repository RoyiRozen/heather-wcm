/**
 * Clinician Escalation SMS
 * Sends an SMS to all on-call clinicians whenever an escalation is triggered.
 * Contains patient name, problem summary, severity, and a tap-to-call link.
 */

import { createLogger } from '../../common/src/logger';
import { systemSettingsRepository } from '../../storage/src/repositories/system-settings-repository';

const logger = createLogger('clinician-sms');

/**
 * Build a concise medical summary SMS for the on-call clinician.
 * Exported for the org-roster paging path (escalation-paging.ts) so every
 * on-call page — global or org-scoped — uses the identical body format.
 */
export function buildClinicianSMSBody(opts: {
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
}): string {
    const { patientName, patientPhone, level, reason } = opts;

    // Block 17: 400 (was 200) so an emergency page keeps the quoted patient turn
    // that processEscalationToolCall now appends. Still bounded.
    const truncatedReason = reason.length > 400 ? reason.slice(0, 397) + '...' : reason;

    const callLink = patientPhone.startsWith('+')
        ? `tel:${patientPhone}`
        : `tel:+1${patientPhone.replace(/\D/g, '')}`;

    return (
        `🚨 ESCALATION — ${patientName} (${level})\n` +
        `${truncatedReason}\n` +
        `Tap to call patient: ${callLink}\n` +
        `— MedComm Care Companion`
    );
}

function boundedEdPageText(value: string): string {
    return value.length > 400 ? value.slice(0, 397) + '...' : value;
}

/** Build the bounded five-line ED escalation page used by the transition workflow. */
export function buildEdEscalationPageBody(opts: {
    patientLabel: string;
    level: string;
    heard: string;
    toldPatient: string;
    nextStep?: string;
    callLink: string;
}): string {
    const nextStep =
        opts.nextStep && opts.nextStep.length > 0
            ? opts.nextStep
            : opts.level === '911'
              ? 'Patient was coached to call 911; confirm.'
              : '';

    return [
        `🚨 ESCALATION — ${boundedEdPageText(opts.patientLabel)} (${boundedEdPageText(opts.level)})`,
        boundedEdPageText(opts.heard),
        boundedEdPageText(opts.toldPatient),
        boundedEdPageText(nextStep),
        `Tap to call: ${boundedEdPageText(opts.callLink)}`,
    ].join('\n');
}

/**
 * ED transitions page (G8, FEATURE_ED_TRANSITIONS). Opt-in per page: the caller
 * passes this ONLY for a patient it already knows is on the transitions lane,
 * from data already in scope (the detector's `edTransitionsLedger` option). No
 * lookup happens here and none may be added — nothing awaited may sit before a
 * clinician page (fix queue item 2).
 *
 * When absent (every HF and WCM study-arm patient, and every patient at all
 * with the flag off) the body is `buildClinicianSMSBody`, byte for byte.
 */
export interface EdEscalationPageContext {
    /** What Heather told the patient in-turn; the tier default when unset. */
    toldPatient?: string | null;
    /** The action the care team should take; the tier default when unset. */
    nextStep?: string | null;
}

/**
 * Tier defaults for what Heather's script tells the patient at each escalation
 * level. Worded as the SCRIPT, not as an observed fact: this default is used
 * when the caller did not supply what was actually said, and a page must never
 * assert that the patient was told something nobody verified.
 */
function defaultToldPatient(level: string): string {
    const normalized = (level || '').toLowerCase();
    if (normalized === '911' || normalized === 'emergency') {
        return "Heather's script: coach the patient to call 911 now (not confirmed).";
    }
    if (normalized === 'urgent') {
        return "Heather's script: tell the patient the care team will call back today (not confirmed).";
    }
    return "Heather's script: tell the patient the care team will follow up (not confirmed).";
}

/** Tier defaults for what the care team should do next. */
function defaultNextStep(level: string): string {
    const normalized = (level || '').toLowerCase();
    if (normalized === '911' || normalized === 'emergency') {
        return 'Patient was coached to call 911; confirm.';
    }
    if (normalized === 'urgent') return 'Call the patient today.';
    return 'Review at the next care-team touchpoint.';
}

/**
 * THE body builder for a clinician page. Non-lane pages (`ed` absent) are the
 * existing `buildClinicianSMSBody` output, unchanged; lane pages get the
 * five-line ED page. Pure — safe to call on the paging path.
 */
export function buildEscalationPageBody(opts: {
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
    ed?: EdEscalationPageContext | null;
}): string {
    if (!opts.ed) {
        return buildClinicianSMSBody({
            patientName: opts.patientName,
            patientPhone: opts.patientPhone,
            level: opts.level,
            reason: opts.reason,
        });
    }
    // `heard` is the escalation's existing reason/patient-quote text — the same
    // field today's body carries — and is truncated by the same 400-char rule.
    const callLink = opts.patientPhone.startsWith('+')
        ? `tel:${opts.patientPhone}`
        : `tel:+1${opts.patientPhone.replace(/\D/g, '')}`;
    return buildEdEscalationPageBody({
        patientLabel: opts.patientName,
        level: opts.level,
        heard: opts.reason,
        toldPatient: opts.ed.toldPatient?.trim() || defaultToldPatient(opts.level),
        nextStep: opts.ed.nextStep?.trim() || defaultNextStep(opts.level),
        callLink,
    });
}

/**
 * Outcome of a clinician-page attempt so callers can persist delivery state.
 * `attempted` = on-call clinicians targeted; `sent`/`failed` = per-recipient results.
 */
export type ClinicianNotificationResult = {
    attempted: number;
    sent: number;
    failed: number;
    /**
     * ED pilot program (2026-10-16, PLAN 6.6.1 / 6.6.5): set ONLY when nobody was
     * paged on purpose for an ED patient ('outside_hours', 'no_ed_roster'). The
     * row is still created and shown; callers persist this as
     * escalations.notification_skip_reason with notificationStatus 'skipped'.
     */
    skipReason?: 'outside_hours' | 'no_ed_roster';
};

/**
 * Derive the escalation `notificationStatus` from a page attempt.
 * - No recipients to page (none configured) → 'sent' (nothing was dropped).
 * - Any recipient failed (incl. no SMS provider) → 'failed' (a page was dropped).
 * - Nobody paged on purpose for an ED patient (`skipReason`) → 'skipped'.
 */
export function notificationStatusFromResult(
    result: ClinicianNotificationResult
): 'sent' | 'failed' | 'skipped' {
    if (result.failed > 0) return 'failed';
    if (result.skipReason) return 'skipped';
    return 'sent';
}

/**
 * Outcome of a YELLOW non-paging care-team notice.
 * `attempted` = a care-manager contact was configured and we tried to reach them.
 */
export type CareTeamNoticeResult = {
    attempted: boolean;
    delivered: boolean;
    skippedReason?: 'no_contact' | 'no_provider';
};

/**
 * Send a calm, NON-PAGING same-day notice to the patient's assigned care manager
 * for a YELLOW-zone escalation. This is deliberately not the on-call page — the
 * dashboard task is the primary surface; this is a courtesy heads-up. Never throws.
 */
export async function sendCareTeamNonPagingNotice(opts: {
    patientName: string;
    careManagerName?: string | null;
    careManagerContact?: string | null;
    reason: string;
    sendSMS?: (to: string, body: string) => Promise<{ sid?: string }>;
}): Promise<CareTeamNoticeResult> {
    const { careManagerContact } = opts;

    if (!careManagerContact) {
        // No care-manager contact configured — the dashboard task is the notice.
        return { attempted: false, delivered: false, skippedReason: 'no_contact' };
    }

    const truncatedReason =
        opts.reason.length > 200 ? opts.reason.slice(0, 197) + '...' : opts.reason;
    const greetingName = opts.careManagerName ? `${opts.careManagerName}, ` : '';
    const body =
        `ℹ️ CARE TEAM NOTICE (same-day, no page needed)\n` +
        `${greetingName}${opts.patientName} had a check-in that needs same-day review:\n` +
        `${truncatedReason}\n` +
        `Open the Clinician Dashboard when you have a moment.\n` +
        `— MedComm Care Companion`;

    if (!opts.sendSMS) {
        logger.warn('Care-team notice not delivered (no SMS provider)', {
            patientName: opts.patientName,
        });
        return { attempted: true, delivered: false, skippedReason: 'no_provider' };
    }

    try {
        // demo-guard: n/a injected sender seam — the demo dial guard is applied
        // where `sendSMS` is built (clinician-page-sender.ts), so every caller of
        // this function is already covered and a double check would be dead code.
        const result = await opts.sendSMS(careManagerContact, body);
        logger.info('Care-team non-paging notice sent', {
            patientName: opts.patientName,
            sid: result.sid,
        });
        return { attempted: true, delivered: true };
    } catch (error) {
        logger.error('Care-team non-paging notice failed', error);
        return { attempted: true, delivered: false };
    }
}

/**
 * Send an escalation SMS to all on-call clinicians.
 * Never throws — returns a delivery summary so the caller can surface a dropped page.
 */
export async function sendClinicianEscalationSMS(opts: {
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
    sendSMS?: (to: string, body: string) => Promise<{ sid?: string }>;
    /** ED transitions lane only (G8); absent → the body is unchanged. */
    ed?: EdEscalationPageContext | null;
}): Promise<ClinicianNotificationResult> {
    try {
        const clinicians = await systemSettingsRepository.getOnCallClinicians();

        const body = buildEscalationPageBody({
            patientName: opts.patientName,
            patientPhone: opts.patientPhone,
            level: opts.level,
            reason: opts.reason,
            ed: opts.ed,
        });

        if (!opts.sendSMS) {
            // No provider configured — nobody was actually paged. Count every
            // intended recipient as failed so the dropped page is visible.
            logger.warn('Clinician escalation SMS not delivered (no SMS provider)', {
                clinicianCount: clinicians.length,
                level: opts.level,
                body,
            });
            return { attempted: clinicians.length, sent: 0, failed: clinicians.length };
        }

        const results = await Promise.allSettled(
            clinicians.map(async (c) => {
                // demo-guard: n/a injected sender seam — the demo dial guard is
                // applied where `sendSMS` is built (clinician-page-sender.ts);
                // with no injected sender nothing is sent at all.
                const result = await opts.sendSMS!(c.phone, body);
                logger.info('Clinician escalation SMS sent', {
                    clinicianName: c.name || 'unnamed',
                    clinicianPhone: c.phone,
                    sid: result.sid,
                    level: opts.level,
                });
                return result;
            })
        );

        const failed = results.filter((r) => r.status === 'rejected').length;
        if (failed > 0) {
            logger.warn('Some clinician escalation SMS failed', {
                total: clinicians.length,
                failed,
            });
        }
        return { attempted: clinicians.length, sent: clinicians.length - failed, failed };
    } catch (error) {
        logger.error('Failed to send clinician escalation SMS', error);
        // Unknown how many were paged; treat as a failed page so it surfaces.
        return { attempted: 0, sent: 0, failed: 1 };
    }
}
