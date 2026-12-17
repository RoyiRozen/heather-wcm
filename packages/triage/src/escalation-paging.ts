/**
 * Tiered on-call paging with priority-order fallback (PACE / org care teams).
 *
 * The clinical protocol requirement: an escalation page must NEVER dead-end.
 * Recipients are grouped into tiers by `priorityOrder` (0 first). We page the
 * whole first applicable tier; if EVERY send in that tier fails, we fall back
 * to the next tier, and so on until someone is reached or tiers are exhausted.
 *
 * Delivery-state contract (unchanged from clinician-sms.ts):
 * - returns a ClinicianNotificationResult; notificationStatusFromResult() maps
 *   any failure to 'failed', so a dropped/partial page ALWAYS surfaces on the
 *   escalation row (`notificationStatus='failed'`) — even when a fallback tier
 *   ultimately delivered. The failure is visible AND a human still got paged.
 * - never throws.
 *
 * minLevel filtering mirrors escalation-targets-sms.ts semantics: a roster
 * entry with minLevel 'urgent' is not paged for a 'moderate' escalation.
 */

import { createLogger } from '../../common/src/logger';
import type { OnCallClinician } from '../../storage/src/repositories/system-settings-repository';
import {
    buildEscalationPageBody,
    type ClinicianNotificationResult,
    type EdEscalationPageContext,
} from './clinician-sms';

const logger = createLogger('escalation-paging');

const LEVEL_RANK: Record<string, number> = { moderate: 0, urgent: 1, emergency: 2 };

/** Should this roster entry be paged at this escalation level? */
export function rosterEntryApplies(entry: OnCallClinician, level: string): boolean {
    const min = LEVEL_RANK[entry.minLevel ?? 'moderate'] ?? 0;
    const lvl = LEVEL_RANK[level] ?? 0;
    return lvl >= min;
}

/** Date-only ISO strings (no time component) are inclusive through end of day. */
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Is this roster entry within its availability window at `now`? (CC-3)
 *
 * Both bounds are INCLUSIVE; absent bounds are unbounded, so legacy entries
 * without the fields are always available. A date-only availableUntil
 * ("2026-08-10") covers through the end of that UTC day. An UNPARSEABLE date
 * is treated as absent (fail-open: a typo in a coverage window must never
 * silently un-page a clinician) — we log and keep the entry eligible.
 */
export function rosterEntryAvailable(entry: OnCallClinician, now: Date = new Date()): boolean {
    if (entry.availableFrom) {
        const from = new Date(entry.availableFrom);
        if (Number.isNaN(from.getTime())) {
            logger.warn('Unparseable availableFrom on roster entry — treating as always available', {
                recipientName: entry.name || 'unnamed',
                availableFrom: entry.availableFrom,
            });
        } else if (now.getTime() < from.getTime()) {
            return false;
        }
    }
    if (entry.availableUntil) {
        const until = new Date(entry.availableUntil);
        if (Number.isNaN(until.getTime())) {
            logger.warn('Unparseable availableUntil on roster entry — treating as always available', {
                recipientName: entry.name || 'unnamed',
                availableUntil: entry.availableUntil,
            });
        } else {
            const untilMs = DATE_ONLY_RE.test(entry.availableUntil.trim())
                ? until.getTime() + MS_PER_DAY - 1 // inclusive through end of UTC day
                : until.getTime();
            if (now.getTime() > untilMs) return false;
        }
    }
    return true;
}

/**
 * Group applicable entries into paging tiers, ordered by priorityOrder asc.
 * Availability windows are applied here — BEFORE the fallback walk — so a tier
 * whose members are all off-rotation simply doesn't exist and the next tier is
 * paged first (e.g. Nadine tier 1 becomes the first tier while Brock is away).
 */
export function buildPagingTiers(
    roster: OnCallClinician[],
    level: string,
    now: Date = new Date()
): OnCallClinician[][] {
    const applicable = roster.filter(
        (entry) => entry.phone && rosterEntryApplies(entry, level) && rosterEntryAvailable(entry, now)
    );
    const byTier = new Map<number, OnCallClinician[]>();
    for (const entry of applicable) {
        const tier = Number.isFinite(entry.priorityOrder) ? (entry.priorityOrder as number) : 0;
        const bucket = byTier.get(tier) ?? [];
        bucket.push(entry);
        byTier.set(tier, bucket);
    }
    return [...byTier.entries()].sort((a, b) => a[0] - b[0]).map(([, entries]) => entries);
}

/**
 * Page an on-call roster tier by tier with fallback.
 *
 * - Tier delivered to ≥1 recipient → stop (later tiers are backups, not fan-out).
 * - Tier fully failed → surface in the aggregate (failed > 0) and try next tier.
 * - No SMS provider → every intended recipient in the first tier counts failed
 *   (matching sendClinicianEscalationSMS semantics); no fallback possible.
 */
export async function pageOnCallRosterWithFallback(opts: {
    roster: OnCallClinician[];
    patientName: string;
    patientPhone: string;
    level: string;
    reason: string;
    sendSMS?: (to: string, body: string) => Promise<{ sid?: string }>;
    /** Injectable clock for availability windows (tests); defaults to now. */
    now?: Date;
    /**
     * Skip this many leading tiers before paging (SLA cadence V2 tier-advance:
     * the primary tier exhausted its re-pages without an acknowledgment, so the
     * backup is paged instead). Out-of-range values fall back to paging the
     * last available tier rather than nobody.
     */
    startTier?: number;
    /** ED transitions lane only (G8); absent → the body is unchanged. */
    ed?: EdEscalationPageContext | null;
}): Promise<ClinicianNotificationResult> {
    try {
        const allTiers = buildPagingTiers(opts.roster, opts.level, opts.now ?? new Date());
        const offset = Math.max(0, Math.min(opts.startTier ?? 0, Math.max(0, allTiers.length - 1)));
        const tiers = allTiers.slice(offset);

        if (tiers.length === 0) {
            // Nothing configured at this level: nothing was dropped. Callers
            // (escalation-notify) fall back to the global on-call page instead.
            return { attempted: 0, sent: 0, failed: 0 };
        }

        const body = buildEscalationPageBody({
            patientName: opts.patientName,
            patientPhone: opts.patientPhone,
            level: opts.level,
            reason: opts.reason,
            ed: opts.ed,
        });

        if (!opts.sendSMS) {
            const intended = tiers[0].length;
            logger.warn('Org on-call page not delivered (no SMS provider)', {
                tierSize: intended,
                level: opts.level,
            });
            return { attempted: intended, sent: 0, failed: intended };
        }

        let attempted = 0;
        let sent = 0;
        let failed = 0;

        for (let tierIndex = 0; tierIndex < tiers.length; tierIndex++) {
            const tier = tiers[tierIndex];
            attempted += tier.length;

            const results = await Promise.allSettled(
                tier.map(async (entry) => {
                    const result = await opts.sendSMS!(entry.phone, body);
                    logger.info('Org on-call escalation SMS sent', {
                        recipientName: entry.name || 'unnamed',
                        tier: offset + tierIndex,
                        sid: result.sid,
                        level: opts.level,
                    });
                    return result;
                })
            );

            const tierFailed = results.filter((r) => r.status === 'rejected').length;
            const tierSent = tier.length - tierFailed;
            sent += tierSent;
            failed += tierFailed;

            if (tierSent > 0) {
                // Someone in this tier was reached — later tiers stay in reserve.
                if (tierFailed > 0) {
                    logger.warn('Partial tier delivery on org on-call page', {
                        tier: offset + tierIndex,
                        tierSize: tier.length,
                        tierFailed,
                    });
                }
                break;
            }

            // Whole tier failed → fall back.
            const hasNextTier = tierIndex + 1 < tiers.length;
            logger.error('Entire on-call paging tier failed', undefined, {
                tier: offset + tierIndex,
                tierSize: tier.length,
                fallingBack: hasNextTier,
                level: opts.level,
            });
        }

        return { attempted, sent, failed };
    } catch (error) {
        logger.error('Org on-call paging failed unexpectedly', error);
        // Unknown how many were paged; treat as a failed page so it surfaces.
        return { attempted: 0, sent: 0, failed: 1 };
    }
}
