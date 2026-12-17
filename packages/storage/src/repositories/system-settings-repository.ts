/**
 * System Settings Repository
 * Key-value store for global configuration (e.g., on-call clinician phone)
 */

import { eq } from 'drizzle-orm';
import { db } from '../db';
import { systemSettings } from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('system-settings-repository');

const DEFAULT_ON_CALL_PHONE = '2125550199';

/**
 * Care-team roles an on-call roster entry can hold. Informational for the
 * admin console and page logs; routing itself is driven by minLevel /
 * priorityOrder / availability, not by role.
 */
export const ON_CALL_ROLES = [
    'clinician',
    'care_manager',
    'physician',
    'nurse',
    'navigator',
    'pi',
    'other',
] as const;
export type OnCallRole = (typeof ON_CALL_ROLES)[number];

export interface OnCallClinician {
    name: string;
    phone: string;
    /** Care-team role (defaults to 'clinician' when absent — legacy rosters). */
    role?: OnCallRole;
    /**
     * PACE/org rosters (optional; ignored by the legacy global page path):
     * minLevel — only page this person at/above this escalation level.
     * priorityOrder — paging tier; 0 is paged first, higher tiers are the
     * fallback chain when an entire earlier tier fails to deliver.
     */
    minLevel?: 'moderate' | 'urgent' | 'emergency';
    priorityOrder?: number;
    /**
     * Availability window (CC-3, on-call coverage). ISO date strings —
     * date-only ("2026-07-31") or full timestamps. Both bounds are INCLUSIVE;
     * a date-only availableUntil covers through the end of that UTC day.
     * Absent field(s) = unbounded on that side (always available if both
     * absent), so rosters written before this field existed keep working
     * unchanged. An entry outside its window is skipped by the tier walk in
     * packages/triage/src/escalation-paging.ts (rosterEntryAvailable).
     */
    availableFrom?: string;
    availableUntil?: string;
}

/** systemSettings key for an org-scoped on-call roster. */
export function onCallCliniciansKeyForOrg(organizationId: string): string {
    return `on_call_clinicians:${organizationId}`;
}

/**
 * systemSettings key for an org's EMERGENCY DEPARTMENT on-call roster (ED pilot
 * program, 2026-10-16, PLAN 6.6.5). Alerts for patients on an ED protocol page
 * ONLY this list: never the org (CTP) roster, the global list or the default
 * number. Empty means nobody is paged and the alert waits on the dashboard.
 */
export function edOnCallCliniciansKeyForOrg(organizationId: string): string {
    return `${onCallCliniciansKeyForOrg(organizationId)}:ed`;
}

/**
 * systemSettings key for an org's ED active hours (PLAN 6.6.1, D8), JSON
 * `{ "start": "HH:MM", "end": "HH:MM" }` in the patient's local time. Unset =
 * the program default (ED_ACTIVE_HOURS_DEFAULT, 09:00 to 21:00).
 */
export function edActiveHoursKeyForOrg(organizationId: string): string {
    return `ed_active_hours:${organizationId}`;
}

/** One number on an org's nurse line (FEATURE_NURSE_LIVE_CALLS). */
export interface NurseLineNumber {
    name: string;
    phone: string;
}

/**
 * systemSettings key for an org's nurse line (FEATURE_NURSE_LIVE_CALLS): the
 * numbers that ring, all at once, when a patient with "Nurse takes the calls"
 * answers. Empty = Heather takes those calls, as today.
 */
export function nurseLineKeyForOrg(organizationId: string): string {
    return `nurse_line_phones:${organizationId}`;
}

/**
 * systemSettings key mapping a stable, human-chosen org slug (e.g. "wcm-ctp")
 * to an organizations.id. Organizations have no slug column; this JSON-settings
 * mapping lets seed scripts stay idempotent and lets env config (PILOT_ORG_SLUG)
 * reference an org without hardcoding a UUID.
 */
export function organizationSlugKey(slug: string): string {
    return `organization_slug:${slug.trim().toLowerCase()}`;
}

export const ED_FOLLOW_UP_OFFICE_HOURS_KEY = 'ed_follow_up_office_hours';
export const ED_AFTER_HOURS_REPLY_NUMBER_KEY = 'ed_after_hours_reply_number';

/** One open window, local to `timeZone` (0 = Sunday ... 6 = Saturday, "HH:MM" 24-hour). */
export interface EdFollowUpOfficeHoursWindow {
    day: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    open: string;
    close: string;
}

/** Structurally identical to the where-to-go `OfficeHours` contract (storage does not import triage). */
export interface EdFollowUpOfficeHoursSetting {
    timeZone: string;
    weekly: EdFollowUpOfficeHoursWindow[];
}

const HHMM = /^(?:[01]?\d|2[0-3]):[0-5]\d$|^24:00$/;

function isValidTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone });
        return true;
    } catch {
        return false;
    }
}

/**
 * Parse the stored hours. Anything unreadable (not JSON, a bad time zone, a bad
 * day or time, an empty schedule) is null, which readers treat as closed.
 */
export function parseEdFollowUpOfficeHours(raw: unknown): EdFollowUpOfficeHoursSetting | null {
    let value: unknown = raw;
    if (typeof raw === 'string') {
        if (!raw.trim()) return null;
        try {
            value = JSON.parse(raw);
        } catch {
            return null;
        }
    }
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { timeZone?: unknown; weekly?: unknown };
    if (typeof candidate.timeZone !== 'string' || !candidate.timeZone.trim() || !isValidTimeZone(candidate.timeZone)) {
        return null;
    }
    if (!Array.isArray(candidate.weekly) || candidate.weekly.length === 0) return null;
    const weekly: EdFollowUpOfficeHoursWindow[] = [];
    for (const entry of candidate.weekly) {
        const w = entry as { day?: unknown; open?: unknown; close?: unknown };
        if (typeof w.day !== 'number' || !Number.isInteger(w.day) || w.day < 0 || w.day > 6) return null;
        if (typeof w.open !== 'string' || !HHMM.test(w.open) || typeof w.close !== 'string' || !HHMM.test(w.close)) {
            return null;
        }
        weekly.push({ day: w.day as EdFollowUpOfficeHoursWindow['day'], open: w.open, close: w.close });
    }
    return { timeZone: candidate.timeZone.trim(), weekly };
}

class SystemSettingsRepository {
    /**
     * Get a setting value by key. A database error reads as null, unless
     * `throwOnError` is set (the ED roster read on the paging path, R2 P1-3).
     */
    async get(key: string, options?: { throwOnError?: boolean }): Promise<string | null> {
        try {
            const rows = await db
                .select()
                .from(systemSettings)
                .where(eq(systemSettings.key, key))
                .limit(1);

            return rows.length > 0 ? rows[0].value : null;
        } catch (error) {
            logger.error('Error fetching setting', error, { key });
            if (options?.throwOnError) throw error;
            return null;
        }
    }

    /**
     * Set a setting value (upsert)
     */
    async set(key: string, value: string, updatedByUserId?: string): Promise<void> {
        try {
            const existing = await db
                .select()
                .from(systemSettings)
                .where(eq(systemSettings.key, key))
                .limit(1);

            if (existing.length > 0) {
                await db
                    .update(systemSettings)
                    .set({
                        value,
                        updatedAt: new Date(),
                        updatedBy: updatedByUserId || null,
                    })
                    .where(eq(systemSettings.key, key));
            } else {
                await db.insert(systemSettings).values({
                    key,
                    value,
                    updatedAt: new Date(),
                    updatedBy: updatedByUserId || null,
                });
            }

            logger.info('Setting updated', { key });
        } catch (error) {
            logger.error('Error updating setting', error, { key });
            throw error;
        }
    }

    /**
     * Get the on-call clinician phone number (legacy single-clinician accessor).
     * Returns the first clinician's phone or the default.
     */
    async getOnCallClinicianPhone(): Promise<string> {
        const clinicians = await this.getOnCallClinicians();
        return clinicians.length > 0 ? clinicians[0].phone : DEFAULT_ON_CALL_PHONE;
    }

    /**
     * Update the on-call clinician phone number (legacy single-clinician accessor)
     */
    async setOnCallClinicianPhone(phone: string, updatedByUserId?: string): Promise<void> {
        await this.set('on_call_clinician_phone', phone, updatedByUserId);
    }

    /**
     * ED follow-up office number (CC-9 transfer target; value is decision D-7).
     * Null until configured — callers must fall back to the care-team target.
     */
    async getEdFollowUpOfficePhone(): Promise<string | null> {
        const phone = await this.get('ed_follow_up_office_phone');
        return phone && phone.trim() ? phone.trim() : null;
    }

    async setEdFollowUpOfficePhone(phone: string, updatedByUserId?: string): Promise<void> {
        await this.set('ed_follow_up_office_phone', phone, updatedByUserId);
    }

    /**
     * ED pilot program (WS-B, 6.2.3): the ED follow-up office's weekly hours, the
     * same shape as `OfficeHours` in packages/triage/src/where-to-go/types.ts.
     * Null when unset, empty or unreadable, which every reader treats as
     * "closed" (O2): outside its hours the office is never offered.
     */
    async getEdFollowUpOfficeHours(): Promise<EdFollowUpOfficeHoursSetting | null> {
        return parseEdFollowUpOfficeHours(await this.get(ED_FOLLOW_UP_OFFICE_HOURS_KEY));
    }

    /** Null or an empty schedule clears the hours (the office then reads as closed). */
    async setEdFollowUpOfficeHours(
        hours: EdFollowUpOfficeHoursSetting | null,
        updatedByUserId?: string
    ): Promise<void> {
        const value = hours && hours.weekly.length > 0 ? JSON.stringify(hours) : '';
        await this.set(ED_FOLLOW_UP_OFFICE_HOURS_KEY, value, updatedByUserId);
    }

    /**
     * ED pilot program (WS-B, 6.2.3): the number the after-hours text reply gives
     * for non-emergency questions. Empty by default, meaning "the number on your
     * discharge papers"; the ED follow-up office is never the default because it
     * is not open around the clock. When set it joins the numbers block.
     */
    async getEdAfterHoursReplyNumber(): Promise<string | null> {
        const phone = await this.get(ED_AFTER_HOURS_REPLY_NUMBER_KEY);
        return phone && phone.trim() ? phone.trim() : null;
    }

    async setEdAfterHoursReplyNumber(phone: string, updatedByUserId?: string): Promise<void> {
        await this.set(ED_AFTER_HOURS_REPLY_NUMBER_KEY, phone, updatedByUserId);
    }

    /**
     * Call-center number (live transfer target, same contract as the ED
     * follow-up office number). Null until configured — callers must fall
     * back to the care-team target.
     */
    async getCallCenterPhone(): Promise<string | null> {
        const phone = await this.get('call_center_phone');
        return phone && phone.trim() ? phone.trim() : null;
    }

    async setCallCenterPhone(phone: string, updatedByUserId?: string): Promise<void> {
        await this.set('call_center_phone', phone, updatedByUserId);
    }

    /**
     * Get all on-call clinicians. Reads from `on_call_clinicians` (JSON array).
     * Falls back to the legacy `on_call_clinician_phone` single-value key.
     */
    async getOnCallClinicians(): Promise<OnCallClinician[]> {
        const json = await this.get('on_call_clinicians');
        if (json) {
            try {
                const parsed = JSON.parse(json);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    return parsed;
                }
            } catch {
                logger.warn('Invalid JSON in on_call_clinicians, falling back to legacy key');
            }
        }

        const legacyPhone = await this.get('on_call_clinician_phone');
        if (legacyPhone) {
            return [{ name: '', phone: legacyPhone }];
        }
        return [{ name: '', phone: DEFAULT_ON_CALL_PHONE }];
    }

    /**
     * Replace the full list of on-call clinicians.
     */
    async setOnCallClinicians(clinicians: OnCallClinician[], updatedByUserId?: string): Promise<void> {
        await this.set('on_call_clinicians', JSON.stringify(clinicians), updatedByUserId);
    }

    /**
     * Org-scoped on-call roster (PACE tenancy). Reads `on_call_clinicians:<orgId>`.
     * Returns [] when the org has no roster configured — callers decide whether
     * to fall back to the global list (escalation-notify does, so a missing org
     * roster never silently drops a page).
     */
    async getOnCallCliniciansForOrg(organizationId: string): Promise<OnCallClinician[]> {
        const json = await this.get(onCallCliniciansKeyForOrg(organizationId));
        if (!json) return [];
        try {
            const parsed = JSON.parse(json);
            if (Array.isArray(parsed)) return parsed;
        } catch {
            logger.warn('Invalid JSON in org on-call roster', { organizationId });
        }
        return [];
    }

    /** Replace an org's on-call roster (see getOnCallCliniciansForOrg). */
    async setOnCallCliniciansForOrg(
        organizationId: string,
        clinicians: OnCallClinician[],
        updatedByUserId?: string
    ): Promise<void> {
        await this.set(
            onCallCliniciansKeyForOrg(organizationId),
            JSON.stringify(clinicians),
            updatedByUserId
        );
    }

    /**
     * ED department roster (`on_call_clinicians:<orgId>:ed`). Returns [] when
     * unset or invalid. Callers NEVER fall back to the org, CTP or global list
     * for an ED patient (escalation-notify.ts): [] means no page.
     */
    async getEdOnCallCliniciansForOrg(organizationId: string): Promise<OnCallClinician[]> {
        const json = await this.get(edOnCallCliniciansKeyForOrg(organizationId));
        if (!json) return [];
        try {
            const parsed = JSON.parse(json);
            if (Array.isArray(parsed)) return parsed;
        } catch {
            logger.warn('Invalid JSON in ED on-call roster', { organizationId });
        }
        return [];
    }

    /**
     * The ED roster for the paging chokepoint (review R2 P1-3). Same parse as
     * getEdOnCallCliniciansForOrg, but a database error THROWS instead of
     * reading as "no roster": escalation-notify records a failed read as a
     * failed page (red banner, SLA re-page), never as `no_ed_roster`.
     */
    async getEdOnCallCliniciansForOrgOrThrow(organizationId: string): Promise<OnCallClinician[]> {
        const json = await this.get(edOnCallCliniciansKeyForOrg(organizationId), { throwOnError: true });
        if (!json) return [];
        try {
            const parsed = JSON.parse(json);
            if (Array.isArray(parsed)) return parsed;
        } catch {
            logger.warn('Invalid JSON in ED on-call roster', { organizationId });
        }
        return [];
    }

    /** Replace an org's ED roster (see getEdOnCallCliniciansForOrg). An empty list clears it. */
    async setEdOnCallCliniciansForOrg(
        organizationId: string,
        clinicians: OnCallClinician[],
        updatedByUserId?: string
    ): Promise<void> {
        await this.set(edOnCallCliniciansKeyForOrg(organizationId), JSON.stringify(clinicians), updatedByUserId);
    }

    /** An org's nurse line numbers (`nurse_line_phones:<orgId>`); [] when unset or invalid. */
    async getNurseLineForOrg(organizationId: string): Promise<NurseLineNumber[]> {
        const json = await this.get(nurseLineKeyForOrg(organizationId));
        if (!json) return [];
        try {
            const parsed = JSON.parse(json);
            if (Array.isArray(parsed)) {
                return parsed.filter(
                    (n): n is NurseLineNumber => !!n && typeof n.phone === 'string' && n.phone.length > 0
                );
            }
        } catch {
            logger.warn('Invalid JSON in nurse line numbers', { organizationId });
        }
        return [];
    }

    /** Replace an org's nurse line numbers. An empty list clears it. */
    async setNurseLineForOrg(organizationId: string, numbers: NurseLineNumber[], updatedByUserId?: string): Promise<void> {
        await this.set(nurseLineKeyForOrg(organizationId), JSON.stringify(numbers), updatedByUserId);
    }

    /** Raw ED active-hours JSON for an org (`ed_active_hours:<orgId>`), or null when unset. */
    async getEdActiveHoursRaw(organizationId: string): Promise<string | null> {
        return this.get(edActiveHoursKeyForOrg(organizationId));
    }

    async setEdActiveHoursRaw(organizationId: string, value: string, updatedByUserId?: string): Promise<void> {
        await this.set(edActiveHoursKeyForOrg(organizationId), value, updatedByUserId);
    }

    /**
     * Resolve an org slug (see organizationSlugKey) to an organization id.
     * Returns null when unmapped; never throws (get() swallows lookup errors).
     */
    async getOrganizationIdBySlug(slug: string): Promise<string | null> {
        const value = await this.get(organizationSlugKey(slug));
        const trimmed = value?.trim();
        return trimmed ? trimmed : null;
    }

    /** Point an org slug at an organization id (upsert). */
    async setOrganizationIdForSlug(
        slug: string,
        organizationId: string,
        updatedByUserId?: string
    ): Promise<void> {
        await this.set(organizationSlugKey(slug), organizationId, updatedByUserId);
    }
}

export const systemSettingsRepository = new SystemSettingsRepository();
