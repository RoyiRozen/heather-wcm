/**
 * Welcome SMS (P1 B2C) — the engaging first text the moment someone signs up.
 *
 * Three moments, three templates:
 * - 'early_access': founding-family lead captured, trial not yet started
 * - 'enrolled':     patient enrolled through the funnel (TCPA consent recorded)
 * - 'consumer':     Consumer Heather phone-first signup verified (personal
 *                   health agent voice; copy lives in
 *                   packages/models/src/consumer-system-prompt.ts so the
 *                   protocol template and this send share one source)
 * - 'onboarding_call': the heads-up before the 5-minute welcome call for a
 *                   QR discharge sign-up (/signup/quick): DISCHARGE_DAY1_SMS,
 *                   the sibling of the ED pilot's day-1 text (care-team-sms.ts).
 *
 * Rules: warm Heather voice, short, save-my-number nudge, 911 line, STOP opt-out.
 * Never throws — returns a status so callers can record delivery without failing
 * the signup. Copy flagged for Dr. Daniels' review (launch-gate item).
 */

import { isRecordingDisclosureOnForOrg, recordDisclosureDelivered } from './recording-disclosure';
import { recordingDisclosureWelcomeLine } from '../../../../packages/triage/src/recording-disclosure';
import { createSMSClient, type SMSClient } from '../../../../packages/transport/src/sms-client';
import { createLogger } from '../../../../packages/common/src/logger';
import { buildConsumerWelcomeSms } from '../../../../packages/models/src/consumer-system-prompt';
import { assertAutomatedContactAllowed } from '../../../../packages/storage/src/lib/outbound-dial-target';
import { dischargeDay1Sms } from './care-team-sms';

const logger = createLogger('welcome-sms');

export type WelcomeKind = 'early_access' | 'enrolled' | 'consumer' | 'onboarding_call';
/** 'blocked' = refused by the demo-org dial guard (kept short: the
 *  early_access lead column that stores this is varchar(20)). */
export type WelcomeSmsStatus = 'sent' | 'failed' | 'skipped' | 'blocked';

export function buildWelcomeSMSBody(opts: {
    firstName: string;
    kind: WelcomeKind;
    language?: 'en' | 'es';
    /**
     * FEATURE_DISCHARGE_PHOTOS (DISCHARGE_PHOTOS_QR_INVITE): one more sentence
     * appended as ". " + line. Absent or empty = byte-identical body.
     */
    extraLine?: string | null;
}): string {
    const body = buildWelcomeSMSBaseBody(opts);
    if (!opts.extraLine) return body;
    // Nov 23, 2026 (code review): most bodies already end a sentence ("Reply
    // STOP to opt out."), so ". " gave "opt out.. Calls with Heather…". Only a
    // body that does not end in . ! or ? gets the ". " joiner.
    return /[.!?]$/.test(body) ? `${body} ${opts.extraLine}` : `${body}. ${opts.extraLine}`;
}

function buildWelcomeSMSBaseBody(opts: {
    firstName: string;
    kind: WelcomeKind;
    language?: 'en' | 'es';
}): string {
    const name = opts.firstName.trim().split(' ')[0] || 'there';

    if (opts.kind === 'consumer') {
        return buildConsumerWelcomeSms(name);
    }

    if (opts.kind === 'onboarding_call') {
        return dischargeDay1Sms(opts.language);
    }

    if (opts.language === 'es' && opts.kind === 'enrolled') {
        return (
            `Hola ${name}, soy Heather 💙 tu compañera de cuidado de MedComm. ` +
            `Ya está todo listo. Te llamaré pronto para saludarte y planear tus chequeos. ` +
            `Guarda mi número para reconocerme. Puedes llamarme o escribirme cuando quieras. ` +
            `En una emergencia llama al 911. Responde STOP para cancelar.`
        );
    }

    if (opts.kind === 'enrolled') {
        return (
            `Hi ${name}, it's Heather 💙 your care companion from MedComm. ` +
            `You're all set. I'll call soon to say hello and plan your check-ins. ` +
            `Save my number so you know it's me. You can call or text me anytime. ` +
            `In an emergency always call 911. Reply STOP to opt out.`
        );
    }

    return (
        `Hi ${name}, it's Heather 💙 from MedComm. You're on the founding families list! ` +
        `I'll text you the moment your free trial is ready to start. ` +
        `Save my number so you know it's me. ` +
        `In an emergency always call 911. Reply STOP to opt out.`
    );
}

/** Best-effort send. 'skipped' = Twilio not configured (e.g. local dev). */
export async function sendWelcomeSMS(opts: {
    to: string;
    firstName: string;
    kind: WelcomeKind;
    language?: 'en' | 'es';
    /** FEATURE_DISCHARGE_PHOTOS: see buildWelcomeSMSBody. */
    extraLine?: string | null;
    /** Who this welcome is for, so the demo-org dial guard can resolve the org. */
    patientId?: string | null;
    organizationId?: string | null;
}): Promise<WelcomeSmsStatus> {
    // Demo-org dial guard: even the very first text of an enrollment must land
    // on a number in DEMO_ALLOWED_PHONES when the patient is in the `demo` org.
    const demoGuard = await assertAutomatedContactAllowed({
        patientId: opts.patientId,
        organizationId: opts.organizationId,
        to: opts.to,
    });
    if (!demoGuard.allowed) {
        logger.warn('Welcome SMS blocked by the demo dial guard', {
            kind: opts.kind,
            patientId: opts.patientId ?? null,
            reason: demoGuard.reason,
        });
        return 'blocked';
    }

    let client: SMSClient;
    try {
        client = createSMSClient();
    } catch {
        logger.warn('Welcome SMS skipped (Twilio not configured)', { kind: opts.kind });
        return 'skipped';
    }

    try {
        // Recording disclosure (demo orgs first): one more sentence for a patient
        // welcome in a listed org. Every other welcome is byte-identical.
        const disclose =
            (opts.kind === 'enrolled' || opts.kind === 'onboarding_call') &&
            (await isRecordingDisclosureOnForOrg(opts.organizationId));
        // The disclosure sentence keeps its own period (code review, Nov 23).
        const extraLine = disclose
            ? [opts.extraLine, recordingDisclosureWelcomeLine(opts.language ?? 'en')]
                  .filter(Boolean)
                  .join('. ')
            : opts.extraLine;
        const body = buildWelcomeSMSBody({ ...opts, extraLine });
        const result = await client.sendSMSWithRetry({ to: opts.to, body });
        logger.info('Welcome SMS sent', { kind: opts.kind, sid: result.sid });
        if (disclose && opts.patientId) {
            void recordDisclosureDelivered({ patientId: opts.patientId, source: 'welcome_sms' });
        }
        return 'sent';
    } catch (error) {
        logger.error('Welcome SMS failed', error, { kind: opts.kind });
        return 'failed';
    }
}
