/**
 * Escalation notification router (P1 task 19, behind FEATURE_FAMILY_ESCALATIONS;
 * extended for PACE org care teams).
 *
 * One decision point for "who gets paged":
 * - TEST patients (caseContext.testPatient === true, or the Clinical Studio
 *   org; see test-paging.ts) → ONLY the numbers in TEST_PAGE_RECIPIENTS. No
 *   roster, no global list, no caregivers. Empty list → nobody, `failed`.
 * - Flag OFF (default) → exactly today's behavior: on-call clinician page.
 * - Flag ON + patient belongs to an INDIVIDUAL (B2C) org → family escalation
 *   targets (level-filtered), never the pilot on-call clinician. If the family
 *   configured no targets, nobody is paged (the product spec: B2C escalations
 *   go only where the family directed them; Heather already gave the patient
 *   911 guidance in-call) — we log loudly and report a clean delivery summary.
 * - Patient belongs to a PRACTICE / HEALTH_SYSTEM org WITH an org on-call
 *   roster configured (`on_call_clinicians:<orgId>`) → tiered page with
 *   priority-order fallback (escalation-paging.ts). A missing/empty org roster
 *   falls through to the global page so a misconfigured org never drops a page.
 * - ED patients (ED pilot program 2026-10-16, PLAN 6.6.5, always on; see
 *   ed-pilot/alert-routing.ts for who counts) → ONLY the department roster
 *   `on_call_clinicians:<orgId>:ed`. Never the org (CTP) roster, the global
 *   list or the default number. Empty ED roster → nobody paged, the row stays
 *   on the dashboard, `skipReason: 'no_ed_roster'` and a `no_ed_roster` log line.
 *   A roster READ failure is a failed page (`failed: 1`), never `no_ed_roster`.
 *   A patient whose lane is only GUESSED (`ed_lane_fallback`: the preset lookup
 *   failed) is never held back: the ED roster when it is filled, else the org
 *   and global pages exactly as before this program (review R2 P1-2).
 * - Everyone else (pilot/legacy patients) → global clinician page, unchanged.
 * - FEATURE_CAREGIVER_ROUTING (additive, org/global paths only): after the
 *   clinician page, the patient's active family_seat targets also get a
 *   family-appropriate SMS. Their delivery never feeds notificationStatus.
 *
 * Contract-preserving: returns ClinicianNotificationResult so callers'
 * notificationStatusFromResult bookkeeping and the 30-min dedup stay identical.
 * Never throws.
 */

import { createLogger } from '../../common/src/logger';
import {
    sendClinicianEscalationSMS,
    type ClinicianNotificationResult,
    type EdEscalationPageContext,
} from './clinician-sms';
import { sendEscalationSMSToTargets } from './escalation-targets-sms';
import { pageOnCallRosterWithFallback } from './escalation-paging';
import { escalationTargetRepository } from '../../storage/src/repositories/escalation-target-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { organizationRepository } from '../../storage/src/repositories/organization-repository';
import { isConsumerPatient } from '../../storage/src/lib/consumer-patient';
import { systemSettingsRepository } from '../../storage/src/repositories/system-settings-repository';
import {
    isDispositionRoutingEnabled,
    withDispositionNote,
    type DispositionRecommendation,
} from './disposition-routing';
import { parseTestPageRecipients, testPagingReason, type TestPagingReason } from './test-paging';
import {
    decideEdAlertPatient,
    edAlertRowDecision,
    isKnownEdAlertBasis,
    type EdAlertBasis,
} from './ed-pilot/alert-routing';
import { isEdSafetyOpsEnabled } from './ed-pilot/settings';
import { isPatientWithinEdActiveHours } from './ed-pilot/hours-runtime';

const logger = createLogger('escalation-notify');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
function familyRoutingEnabled(): boolean {
    return TRUE_VALUES.has((process.env.FEATURE_FAMILY_ESCALATIONS ?? '').trim().toLowerCase());
}
function caregiverRoutingEnabled(): boolean {
    return TRUE_VALUES.has((process.env.FEATURE_CAREGIVER_ROUTING ?? '').trim().toLowerCase());
}
/**
 * Consumer Heather (2026-08-17): a consumer patient (caseContext.source =
 * 'consumer_signup', always in an `individual` org) has NO care team. Their
 * escalations go to the family/emergency contacts THEY added — never to the
 * on-call clinician page — regardless of FEATURE_FAMILY_ESCALATIONS. Only
 * reachable when FEATURE_CONSUMER_AGENT is on (that is the only way a consumer
 * patient row exists), so pilot routing is byte-for-byte unchanged otherwise.
 */
function consumerAgentEnabled(): boolean {
    return TRUE_VALUES.has((process.env.FEATURE_CONSUMER_AGENT ?? '').trim().toLowerCase());
}

export interface NotifyEscalationOptions {
    patientId?: string | null;
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
    sendSMS?: (to: string, body: string) => Promise<{ sid?: string }>;
    /**
     * SLA cadence V2 tier-advance: skip this many leading on-call tiers, because
     * the primary tier exhausted its re-pages without acknowledging. Only
     * meaningful for org-routed patients (the global page has no tiers).
     */
    startTier?: number;
    /**
     * Disposition routing (FEATURE_DISPOSITION_ROUTING): Heather's suggested
     * destination within the band. When the flag is on and this is set, one
     * "Suggested destination: …" line is appended to the reason text. It never
     * changes WHO is paged.
     */
    dispositionRecommendation?: DispositionRecommendation | null;
    /**
     * ED pilot program (6.6.1): when the alert happened (the escalation row's
     * createdAt, which is the simulated clock for a time-travel test call). The
     * ED active-hours check uses it; absent = now.
     */
    observedAt?: Date | null;
    /**
     * ED transitions action ledger (FEATURE_ED_TRANSITIONS, ADD-A2). When the
     * caller passes the escalation this page belongs to, ONE `paged` action and
     * — for an emergency/urgent red flag — ONE `handoff` are recorded AFTER the
     * page outcome is known.
     *
     * Deliberately additive and inert by default: who is paged, the 30-minute
     * dedup and `notificationStatus` are all decided above and are not read,
     * written or delayed by this. The recording is lane-gated (ED transitions
     * patients only) and wrapped so a ledger failure can never affect the page
     * this function just reported on.
     */
    edTransitionsLedger?: {
        escalationId: string;
        promptType: string;
        /** The transcript, when the escalation was raised during a call or SMS turn. */
        transcriptId?: string | null;
        /** True when Heather told the patient in-turn that a person would follow up. */
        toldPatient?: boolean;
        /**
         * G8: true when the caller already knows (from data in scope) that this
         * patient is on the ED transitions lane. ONLY then does the page body
         * switch to the five-line ED format. No lookup is performed here —
         * nothing awaited may sit before a page.
         */
        onTransitionsLane?: boolean;
        /** Disposition note, when one was recommended, used as the next step. */
        dispositionNote?: string | null;
    };
}

/**
 * G8: the ED page body applies only when the flag is ON and the caller
 * positively knows this patient is on the transitions lane. Synchronous env
 * parse, no I/O — everything else keeps `buildClinicianSMSBody` byte for byte.
 */
function edPageContextFor(opts: NotifyEscalationOptions): EdEscalationPageContext | null {
    const ledger = opts.edTransitionsLedger;
    if (!ledger?.onTransitionsLane) return null;
    if (!TRUE_VALUES.has((process.env.FEATURE_ED_TRANSITIONS ?? '').trim().toLowerCase())) {
        return null;
    }
    return {
        // Tier defaults fill these in when null (clinician-sms.ts).
        toldPatient: ledger.toldPatient
            ? null
            : 'Patient has not been told yet — this page was raised outside the call.',
        nextStep: ledger.dispositionNote ?? null,
    };
}

/**
 * Record the page in the Heather action ledger, AFTER the outcome is known.
 *
 * Runs only for patients on the ED transitions lane, only when the caller
 * supplied the escalation context, and inside its own try/catch: the page has
 * already happened, and `notificationStatus` has already been decided by the
 * caller from the returned result. Nothing here can change either. Never
 * throws.
 */
async function recordEdTransitionsPage(
    opts: NotifyEscalationOptions,
    result: ClinicianNotificationResult
): Promise<void> {
    const ledger = opts.edTransitionsLedger;
    if (!ledger || !opts.patientId) return;
    try {
        const { logHeatherAction, logHeatherHandoff } = await import('./heather-action-sites');
        const patientId = opts.patientId;
        const level = (opts.level || '').toLowerCase();
        const landed = result.sent > 0;

        // The verb: a page went out (or was attempted) at this level. The
        // reason text is NOT copied — it carries the patient's own words.
        await logHeatherAction({
            patientId,
            transcriptId: ledger.transcriptId ?? null,
            kind: 'paged',
            summary: `Paged the care team at the ${level || 'unknown'} level for ${ledger.promptType}.`,
            refType: 'escalation',
            refId: ledger.escalationId,
            outcome: landed ? 'done' : 'failed',
            verification: landed
                ? `page delivered to ${result.sent} of ${result.attempted} contact(s)`
                : `page not delivered (${result.failed} of ${result.attempted} failed)`,
        });

        // The exception: an emergency or urgent red flag is the one thing that
        // always reaches a human, so it is also a handoff with a proposed
        // action. Levels outside those two are pages without an exception row.
        const reason =
            level === 'emergency'
                ? 'emergency_red_flag'
                : level === 'urgent'
                    ? 'urgent_red_flag'
                    : null;
        if (!reason) return;
        await logHeatherHandoff({
            patientId,
            reason,
            summary: `A red flag was found on an ED follow-up contact and the care team was paged at the ${level} level.`,
            refType: 'escalation',
            refId: ledger.escalationId,
            transcriptId: ledger.transcriptId ?? null,
            // Only stamped when Heather said it in-turn; a sweep re-page did
            // not speak to the patient, so the queue shows "patient not yet told".
            ...(ledger.toldPatient ? { promisedToPatientAt: new Date() } : {}),
        });
    } catch (error) {
        logger.error('Failed to record the ED transitions page in the action ledger (non-blocking)', error, {
            patientId: opts.patientId,
        });
    }
}

/**
 * Additive caregiver notification (FEATURE_CAREGIVER_ROUTING): SMS the
 * patient's active family_seat targets ON TOP of whatever clinician page just
 * went out. Deliberately isolated from the returned ClinicianNotificationResult
 * — escalation.notificationStatus records whether the CLINICIAN page landed,
 * and a failed caregiver text must never mask (or fake) a clinician page.
 * Never throws.
 */
async function notifyCaregiversAdditive(opts: NotifyEscalationOptions): Promise<void> {
    if (!caregiverRoutingEnabled() || !opts.patientId) return;
    try {
        const targets = await escalationTargetRepository.listActiveForPatient(opts.patientId);
        const caregivers = targets.filter((t) => t.kind === 'family_seat');
        if (caregivers.length === 0) return;
        const result = await sendEscalationSMSToTargets({
            patientName: opts.patientName,
            patientPhone: opts.patientPhone,
            level: opts.level,
            reason: opts.reason,
            targets: caregivers.map((t) => ({
                kind: t.kind,
                name: t.name,
                phone: t.phone,
                relationship: t.relationship,
                minLevel: t.minLevel,
            })),
            sendSMS: opts.sendSMS,
        });
        if (result.failed > 0) {
            logger.warn('Some additive caregiver escalation SMS failed', {
                patientId: opts.patientId,
                level: opts.level,
                attempted: result.attempted,
                failed: result.failed,
            });
        }
    } catch (error) {
        logger.error('Additive caregiver notification failed (non-blocking)', error, {
            patientId: opts.patientId,
        });
    }
}

/**
 * Test patients (P0-10): page ONLY the numbers in `TEST_PAGE_RECIPIENTS`.
 * The org roster, the global on-call list and caregivers/family are skipped.
 *
 * Delivery reuses `pageOnCallRosterWithFallback` with a one-tier roster built
 * from the env list, so the send goes through the caller's injected `sendSMS`
 * (the guarded sender) exactly like a real page, with the same body format.
 * Empty/unset list → nobody is paged and the result records `failed`, so the
 * dropped page is visible on the escalation row. Logs ids and the recipient
 * COUNT only — never the numbers. Never throws.
 */
async function pageTestRecipientsOnly(
    opts: NotifyEscalationOptions,
    why: TestPagingReason
): Promise<ClinicianNotificationResult> {
    const logContext = {
        callflowEvent: 'escalation.page.test_recipients',
        patientId: opts.patientId ?? null,
        escalationId: opts.edTransitionsLedger?.escalationId ?? null,
        level: opts.level,
        testPatientReason: why,
    };
    try {
        const recipients = parseTestPageRecipients(process.env.TEST_PAGE_RECIPIENTS);
        if (recipients.length === 0) {
            logger.error(
                'Test-patient escalation NOT paged: TEST_PAGE_RECIPIENTS is empty, so test paging has no recipients (real clinicians are never paged for test patients)',
                undefined,
                { ...logContext, recipientCount: 0 }
            );
            return { attempted: 0, sent: 0, failed: 1 };
        }
        const result = await pageOnCallRosterWithFallback({
            roster: recipients.map((phone) => ({
                name: 'test recipient',
                phone,
                minLevel: 'moderate' as const,
                priorityOrder: 0,
            })),
            patientName: opts.patientName,
            patientPhone: opts.patientPhone,
            level: opts.level,
            reason: opts.reason,
            sendSMS: opts.sendSMS,
            ed: edPageContextFor(opts),
        });
        logger.info('Test-patient escalation paged the test recipients only', {
            ...logContext,
            recipientCount: recipients.length,
            attempted: result.attempted,
            sent: result.sent,
            failed: result.failed,
        });
        return result;
    } catch (error) {
        logger.error('Test-patient paging failed unexpectedly', error, logContext);
        return { attempted: 0, sent: 0, failed: 1 };
    }
}

/**
 * Time budget for the preset lookup (review R2 P1-2): a slow database never
 * holds a page back for long. Past it the lookup counts as failed (unknown lane).
 */
const ED_ALERT_PRESET_LOOKUP_BUDGET_MS = 1500;
/** At most this many of the patient's protocols are looked at (the newest first, as the repository orders them). */
const ED_ALERT_PRESET_LOOKUP_MAX_PROTOCOLS = 10;

/**
 * ED pilot program (PLAN 6.6.5): the patient's protocol preset keys, any status,
 * for the ED alert test. Only called for an unkeyed `conditionRoute = 'general'`
 * patient (never for heart failure). Two round trips at most (the protocols,
 * then their templates in parallel), inside a time budget. Null when the lookup
 * failed or ran out of time (the caller then treats the lane as unknown).
 * Never throws.
 */
async function protocolPresetKeysFor(patientId: string): Promise<Array<string | null> | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ED_ALERT_PRESET_LOOKUP_BUDGET_MS);
    });
    const lookup = (async (): Promise<Array<string | null>> => {
        const [{ patientProtocolRepository }, { protocolTemplateRepository }] = await Promise.all([
            import('../../storage/src/repositories/patient-protocol-repository'),
            import('../../storage/src/repositories/protocol-template-repository'),
        ]);
        const protocols = await patientProtocolRepository.findByPatientId(patientId);
        const templateIds = [
            ...new Set(
                protocols
                    .slice(0, ED_ALERT_PRESET_LOOKUP_MAX_PROTOCOLS)
                    .map((protocol) => protocol.templateId)
                    .filter((id): id is string => typeof id === 'string' && id.length > 0)
            ),
        ];
        const templates = await Promise.all(templateIds.map((id) => protocolTemplateRepository.findById(id)));
        return templates.map((template) => template?.presetKey ?? null);
    })();
    try {
        const outcome = await Promise.race([lookup, outOfTime]);
        if (outcome === 'timeout') {
            // The lookup may still settle later; never leave its rejection unhandled.
            lookup.catch(() => undefined);
            logger.warn('ED alert routing: protocol preset lookup ran out of time; the lane is unknown', {
                patientId,
                budgetMs: ED_ALERT_PRESET_LOOKUP_BUDGET_MS,
            });
            return null;
        }
        return outcome;
    } catch (error) {
        logger.warn('ED alert routing: protocol preset lookup failed; the lane is unknown', {
            patientId,
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** Is this an ED patient for paging? Synchronous for keyed and HF patients. Never throws. */
async function resolveEdAlertPatient(
    patient: { id?: string | null; edDiagnosis?: string | null; conditionRoute?: string | null } | null | undefined
): Promise<{ isEd: boolean; basis: EdAlertBasis | null }> {
    const row = edAlertRowDecision(patient);
    if (row.kind === 'ed') return { isEd: true, basis: row.basis };
    if (row.kind === 'not_ed' || !patient?.id) return { isEd: false, basis: null };
    const presetKeys = await protocolPresetKeysFor(patient.id);
    return decideEdAlertPatient(patient, presetKeys);
}

/**
 * Page the ED department roster ONLY (PLAN 6.6.5, invariant 5). No fallback to
 * the org (CTP) roster, the global list or the default number, ever. Empty
 * roster, or nobody on it at this level → nobody paged, `no_ed_roster`. Logs
 * ids and counts only. Never throws.
 */
async function pageEdRosterOnly(
    opts: NotifyEscalationOptions,
    organizationId: string | null,
    basis: EdAlertBasis | null
): Promise<ClinicianNotificationResult> {
    const logContext = {
        patientId: opts.patientId ?? null,
        organizationId,
        escalationId: opts.edTransitionsLedger?.escalationId ?? null,
        level: opts.level,
        edAlertBasis: basis,
    };
    try {
        let roster: Awaited<ReturnType<typeof systemSettingsRepository.getEdOnCallCliniciansForOrgOrThrow>>;
        try {
            roster = organizationId
                ? await systemSettingsRepository.getEdOnCallCliniciansForOrgOrThrow(organizationId)
                : [];
        } catch (readError) {
            // R2 P1-3: a failed read is NOT "no roster". Recorded as a failed page
            // (red banner, SLA re-page), never as skipped/no_ed_roster.
            logger.error('ED roster read failed; recorded as a failed page (no fallback to other rosters)', readError, {
                ...logContext,
                callflowEvent: 'escalation.page.ed_roster_read_failed',
            });
            return { attempted: 0, sent: 0, failed: 1 };
        }
        if (roster.length === 0) {
            logger.warn('no_ed_roster: ED alert not paged (no ED roster set); the alert stays on the dashboard', {
                ...logContext,
                callflowEvent: 'escalation.page.no_ed_roster',
                rosterCount: 0,
            });
            return { attempted: 0, sent: 0, failed: 0, skipReason: 'no_ed_roster' };
        }
        const result = await pageOnCallRosterWithFallback({
            roster,
            patientName: opts.patientName,
            patientPhone: opts.patientPhone,
            level: opts.level,
            reason: opts.reason,
            sendSMS: opts.sendSMS,
            startTier: opts.startTier,
            ed: edPageContextFor(opts),
        });
        if (result.attempted === 0 && result.failed === 0) {
            // Nobody on the ED roster applies at this level (minLevel or
            // availability). Still never the CTP or global list.
            logger.warn('no_ed_roster: no ED roster entry applies at this level; the alert stays on the dashboard', {
                ...logContext,
                callflowEvent: 'escalation.page.no_ed_roster',
                rosterCount: roster.length,
            });
            return { ...result, skipReason: 'no_ed_roster' };
        }
        logger.info('ED alert paged the ED roster only', {
            ...logContext,
            callflowEvent: 'escalation.page.ed_roster',
            attempted: result.attempted,
            sent: result.sent,
            failed: result.failed,
        });
        await notifyCaregiversAdditive(opts);
        return result;
    } catch (error) {
        logger.error('ED roster page failed unexpectedly (no fallback to other rosters)', error, logContext);
        return { attempted: 0, sent: 0, failed: 1 };
    }
}

/**
 * Review R2 P1-2: a patient whose lane is only GUESSED (`ed_lane_fallback`, the
 * preset lookup failed). The ED roster is paged when it is filled and someone
 * on it got the page; otherwise null, and the caller pages exactly as before
 * this program (the org roster, then the global list), because we do not know
 * the patient is an ED patient. A roster read failure is null too. Never throws.
 */
async function pageEdRosterIfFilled(
    opts: NotifyEscalationOptions,
    organizationId: string | null
): Promise<ClinicianNotificationResult | null> {
    const logContext = {
        patientId: opts.patientId ?? null,
        organizationId,
        escalationId: opts.edTransitionsLedger?.escalationId ?? null,
        level: opts.level,
        edAlertBasis: 'ed_lane_fallback' as const,
    };
    try {
        const roster = organizationId
            ? await systemSettingsRepository.getEdOnCallCliniciansForOrgOrThrow(organizationId)
            : [];
        if (roster.length > 0) {
            const result = await pageOnCallRosterWithFallback({
                roster,
                patientName: opts.patientName,
                patientPhone: opts.patientPhone,
                level: opts.level,
                reason: opts.reason,
                sendSMS: opts.sendSMS,
                startTier: opts.startTier,
                ed: edPageContextFor(opts),
            });
            if (result.sent > 0) {
                logger.info('Unknown-lane alert paged the ED roster', {
                    ...logContext,
                    callflowEvent: 'escalation.page.ed_roster_unknown_lane',
                    attempted: result.attempted,
                    sent: result.sent,
                    failed: result.failed,
                });
                await notifyCaregiversAdditive(opts);
                return result;
            }
        }
    } catch (error) {
        logger.warn('Unknown-lane alert: ED roster not usable; paging as before this program', {
            ...logContext,
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    }
    logger.warn('Unknown-lane alert: no ED roster page landed; paging as before this program', {
        ...logContext,
        callflowEvent: 'escalation.page.unknown_lane_fallback',
    });
    return null;
}

/**
 * Page the right people for an escalation. The routing decision, the delivery
 * and the returned ClinicianNotificationResult are exactly what they were; the
 * only addition is the ED-transitions ledger write, which runs AFTER the
 * outcome is known and cannot change it.
 */
export async function notifyEscalationContacts(
    rawOpts: NotifyEscalationOptions
): Promise<ClinicianNotificationResult> {
    const result = await routeEscalationNotification(rawOpts);
    // FIRE-AND-FORGET: the page has already gone out and the caller is about to
    // write `notificationStatus` from `result`. A ledger write must never sit
    // between those two, nor inside a voice tool-result latency budget.
    // `recordEdTransitionsPage` never throws; the catch is belt and braces.
    void recordEdTransitionsPage(rawOpts, result).catch((error) => {
        logger.error('Failed to record the ED transitions page (non-blocking)', error, {
            patientId: rawOpts.patientId,
        });
    });
    return result;
}

async function routeEscalationNotification(
    rawOpts: NotifyEscalationOptions
): Promise<ClinicianNotificationResult> {
    // Additive hook: with disposition routing on, the payload carries the
    // suggested destination as one extra line. Routing below is unchanged.
    const opts: NotifyEscalationOptions =
        isDispositionRoutingEnabled() && rawOpts.dispositionRecommendation
            ? { ...rawOpts, reason: withDispositionNote(rawOpts.reason, rawOpts.dispositionRecommendation) }
            : rawOpts;

    let consumerRouted = false;
    // ED pilot program: once a patient is known to be an ED patient, a later
    // failure never falls back to the org, CTP or global page (invariant 5).
    let edRouted = false;
    // R2 P2-7: whether the ED decision was made inside the try (so the catch
    // path never repeats the lookup, and knows a guess from a fact).
    let edDecision: { isEd: boolean; basis: EdAlertBasis | null } | null = null;
    // P0-10: kept outside the try so a test patient whose org lookup failed
    // still never falls back to the real global page.
    let loadedPatient: {
        id?: string | null;
        caseContext?: string | null;
        edDiagnosis?: string | null;
        conditionRoute?: string | null;
    } | null = null;
    if (opts.patientId) {
        try {
            const patient = await patientRepository.findById(opts.patientId);
            loadedPatient = patient ?? null;
            const organization = patient?.organizationId
                ? await organizationRepository.getById(patient.organizationId)
                : null;

            // P0-10: test patients (caseContext.testPatient === true, or the
            // Clinical Studio org) page ONLY TEST_PAGE_RECIPIENTS — never the
            // org roster, the global list or caregivers. Real patients fall
            // straight through to the unchanged routing below.
            const testReason = testPagingReason(patient, organization);

            // ED pilot program (PLAN 6.6.5, always on): an ED patient pages the
            // ED department roster only. B2C (`individual`) orgs keep their own
            // routing below.
            const edAlert: { isEd: boolean; basis: EdAlertBasis | null } =
                organization?.type === 'individual'
                    ? { isEd: false, basis: null }
                    : await resolveEdAlertPatient(patient);
            edDecision = edAlert;
            // R2 P1-2: only a KNOWN ED patient (keyed or ED preset) is held to the
            // ED roster and the hours. A guess (`ed_lane_fallback`) is never
            // suppressed and never loses the pages it had before this program.
            const edKnown = edAlert.isEd && isKnownEdAlertBasis(edAlert.basis);
            const edGuess = edAlert.isEd && !edKnown;
            if (edKnown) edRouted = true;

            // ED pilot program (6.6.1, D8, behind ED_SAFETY_OPS): outside the ED
            // active hours nobody is paged for an ED alert (test patients too).
            // The row is already created and shown; it waits for the morning.
            if (edKnown && patient && isEdSafetyOpsEnabled()) {
                const { within, context } = await isPatientWithinEdActiveHours(
                    { id: patient.id, organizationId: patient.organizationId, caseContext: patient.caseContext },
                    opts.observedAt ?? new Date()
                );
                if (!within) {
                    logger.info('outside_hours: ED alert not paged; it waits on the dashboard for the morning', {
                        callflowEvent: 'escalation.page.outside_hours',
                        patientId: opts.patientId ?? null,
                        organizationId: organization?.id ?? null,
                        escalationId: opts.edTransitionsLedger?.escalationId ?? null,
                        level: opts.level,
                        timeZone: context.timeZone,
                    });
                    return { attempted: 0, sent: 0, failed: 0, skipReason: 'outside_hours' };
                }
            }

            if (testReason) {
                return await pageTestRecipientsOnly(opts, testReason);
            }
            if (edKnown) {
                return await pageEdRosterOnly(opts, organization?.id ?? null, edAlert.basis);
            }
            if (edGuess) {
                const edRosterResult = await pageEdRosterIfFilled(opts, organization?.id ?? null);
                if (edRosterResult) return edRosterResult;
                // Fall through: the org roster, then the global page, as before.
            }

            consumerRouted =
                consumerAgentEnabled() && organization?.type === 'individual' && isConsumerPatient(patient);

            // PACE / clinical-org routing: page the org's own on-call roster
            // (IDT nurses, UM team) with priority-order fallback. Empty roster
            // → fall through to the global page below (never a dead end).
            if (organization && organization.type !== 'individual') {
                const roster = await systemSettingsRepository.getOnCallCliniciansForOrg(
                    organization.id
                );
                if (roster.length > 0) {
                    const result = await pageOnCallRosterWithFallback({
                        roster,
                        patientName: opts.patientName,
                        patientPhone: opts.patientPhone,
                        level: opts.level,
                        reason: opts.reason,
                        sendSMS: opts.sendSMS,
                        startTier: opts.startTier,
                        ed: edPageContextFor(opts),
                    });
                    // attempted === 0 means nothing on the roster applies at
                    // this level — fall through to the global page instead of
                    // silently paging nobody.
                    if (result.attempted > 0 || result.failed > 0) {
                        await notifyCaregiversAdditive(opts);
                        return result;
                    }
                    logger.warn(
                        'Org roster configured but no entries apply at this level; using global page',
                        { organizationId: organization.id, level: opts.level }
                    );
                }
            }

            if ((familyRoutingEnabled() || consumerRouted) && organization?.type === 'individual') {
                const targets = await escalationTargetRepository.listActiveForPatient(opts.patientId);
                if (targets.length === 0) {
                    // B2C/consumer patient with no configured contacts: by product
                    // spec the escalation goes nowhere external (Heather already
                    // gave 911 guidance in-conversation). Surface it loudly in
                    // logs; the escalation row remains the record.
                    logger.warn('B2C escalation with no family targets configured — nobody paged', {
                        patientId: opts.patientId,
                        level: opts.level,
                    });
                    return { attempted: 0, sent: 0, failed: 0 };
                }
                return await sendEscalationSMSToTargets({
                    patientName: opts.patientName,
                    patientPhone: opts.patientPhone,
                    level: opts.level,
                    reason: opts.reason,
                    targets: targets.map((t) => ({
                        kind: t.kind,
                        name: t.name,
                        phone: t.phone,
                        relationship: t.relationship,
                        minLevel: t.minLevel,
                    })),
                    sendSMS: opts.sendSMS,
                });
            }
        } catch (error) {
            // Routing lookup failed — fall through to the clinician page rather
            // than dropping the notification entirely.
            logger.error('Escalation routing failed; falling back to global clinician page', error, {
                patientId: opts.patientId,
            });
            if (consumerRouted) {
                // A consumer has no clinician to fall back to. Report the failure
                // (notificationStatus 'failed') instead of paging the pilot on-call.
                return { attempted: 1, sent: 0, failed: 1 };
            }
            // P0-10: the patient row loaded and says testPatient, but a later
            // lookup failed — still page only the test team. (A patient that
            // could not be loaded at all keeps the global fallback above.)
            const testReason = testPagingReason(loadedPatient, null);
            if (testReason) {
                return await pageTestRecipientsOnly(opts, testReason);
            }
            // ED pilot program (invariant 5, R2 P2-7): a KNOWN ED patient (keyed,
            // on an ED preset, or already routed as ED) never falls back to the
            // global page. When the failure came before the ED decision (the org
            // lookup threw), the decision is made here, bounded and never
            // throwing. A guessed or unknown lane keeps the global page, as
            // before this program. Recorded as a failed page so the SLA re-page
            // and the red banner apply.
            let knownEd = edRouted || edAlertRowDecision(loadedPatient).kind === 'ed';
            if (!knownEd && !edDecision && loadedPatient && edAlertRowDecision(loadedPatient).kind === 'check_preset') {
                const late = await resolveEdAlertPatient(loadedPatient);
                knownEd = late.isEd && isKnownEdAlertBasis(late.basis);
            }
            if (knownEd) {
                logger.error('ED alert routing failed; not paging any other roster', undefined, {
                    patientId: opts.patientId,
                    callflowEvent: 'escalation.page.ed_routing_failed',
                });
                return { attempted: 0, sent: 0, failed: 1 };
            }
        }
    }

    const globalPageResult = await sendClinicianEscalationSMS({
        patientName: opts.patientName,
        patientPhone: opts.patientPhone,
        level: opts.level,
        reason: opts.reason,
        sendSMS: opts.sendSMS,
        ed: edPageContextFor(opts),
    });
    await notifyCaregiversAdditive(opts);
    return globalPageResult;
}
