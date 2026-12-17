/**
 * Test-patient paging (ED session fix plan P0-10, 2026-09-28).
 *
 * Escalations raised on TEST patients must never page real clinicians. The
 * paging chokepoint (`routeEscalationNotification` in escalation-notify.ts)
 * asks `isTestPagingPatient` right after the patient row loads; a test patient
 * pages ONLY the numbers in env `TEST_PAGE_RECIPIENTS` (comma-separated E.164)
 * and skips the org roster, the global on-call list and caregivers/family.
 *
 * Pure: no I/O, no env reads except through the explicit `raw` argument.
 */

import { parseCaseContext } from '../../storage/src/lib/consumer-patient';

/**
 * Slug of the Clinical Studio org (synthetic review patients). Mirrors
 * `CLINICAL_STUDIO_ORG_SLUG` in apps/api/src/lib/clinical-studio-call.ts;
 * packages/triage cannot import from apps/api, so a test pins the two equal.
 */
export const CLINICAL_STUDIO_PAGING_ORG_SLUG = 'clinical-studio';

export type TestPagingReason = 'case_context_test_patient' | 'clinical_studio_org';

/**
 * Why this patient is a test patient for paging, or null for a real patient.
 *
 * - `caseContext.testPatient === true` (strict boolean; caseContext is a JSON
 *   string column, parsed defensively — malformed JSON = not a test patient).
 * - the patient's organization slug is `clinical-studio`.
 *
 * Deliberately NOT included: the `demo` org and trial patients (demo
 * recordings may rely on today's paging).
 */
export function testPagingReason(
    patient: { caseContext?: string | null } | null | undefined,
    organization: { slug?: string | null } | null | undefined
): TestPagingReason | null {
    if (patient) {
        const ctx = parseCaseContext(patient.caseContext ?? null);
        if (ctx?.testPatient === true) return 'case_context_test_patient';
    }
    if (organization?.slug === CLINICAL_STUDIO_PAGING_ORG_SLUG) return 'clinical_studio_org';
    return null;
}

/** True when an escalation for this patient must page only the test team. */
export function isTestPagingPatient(
    patient: { caseContext?: string | null } | null | undefined,
    organization: { slug?: string | null } | null | undefined
): boolean {
    return testPagingReason(patient, organization) !== null;
}

/**
 * Parse `TEST_PAGE_RECIPIENTS`: comma-separated E.164 numbers. Entries are
 * trimmed, blanks dropped, duplicates removed (first occurrence wins).
 * Unset/empty → [] (the caller then pages nobody and records `failed`).
 */
export function parseTestPageRecipients(raw: string | null | undefined): string[] {
    if (!raw) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of raw.split(',')) {
        const phone = part.trim();
        if (!phone || seen.has(phone)) continue;
        seen.add(phone);
        out.push(phone);
    }
    return out;
}
