/**
 * The empty ED roster is a hard deploy gate (final clinical safety review R1
 * N-03, OWED W2-2). An ED patient's alert pages ONLY the ED department roster
 * `on_call_clinicians:<orgId>:ed` (PLAN 6.6.5), and that roster is empty until
 * an admin fills it. So on the first deploy every organization with ED patients
 * pages nobody for an ED emergency.
 *
 * This file is the one rule, pure: given a snapshot (the organizations with ED
 * patients and how many usable people each ED roster has), which organizations
 * would page nobody. It drives three places:
 * - the always-visible red banner on the Admin console
 *   (GET /api/admin/ed-safety/roster-gate),
 * - the startup warning (ed-roster-check.ts),
 * - the deploy check (scripts/test-deploy-critical.ts with a snapshot file, and
 *   `npm run ed-pilot:roster-gate`, which reads the deploy database).
 *
 * The snapshot carries organization ids, names and COUNTS only: never a phone
 * number or anything about a patient. No I/O here.
 */

/** The Admin card the banner and the deploy warning send people to (exact title). */
export const ED_ROSTER_CARD_TITLE = 'ED alerts: who gets paged';

export interface EdRosterGateOrg {
  organizationId: string;
  /** The organization's display name (null when the row has none). */
  name: string | null;
}

export interface EdRosterGateSnapshot {
  /**
   * Organizations with at least one ED patient (a keyed ED diagnosis, or an
   * active or paused ED preset; wound care excluded), the same rule the paging
   * chokepoint uses.
   */
  orgsWithEdPatients: EdRosterGateOrg[];
  /** Usable people on each org's ED roster (`countUsableEdRosterEntries`). A missing key means 0. */
  edRosterEntries: Record<string, number>;
}

export interface EdRosterGateResult {
  /** True when every organization with ED patients has someone on its ED roster. */
  ok: boolean;
  orgsWithEdPatients: number;
  /** The organizations whose ED alerts page nobody, in snapshot order. */
  missing: EdRosterGateOrg[];
}

/**
 * How many entries could actually be paged: a phone number with at least 10
 * digits (the same rule the Admin form enforces). Any entry can receive an
 * emergency page, whatever its paging level.
 */
export function countUsableEdRosterEntries(
  roster: ReadonlyArray<{ phone?: unknown }> | null | undefined
): number {
  if (!Array.isArray(roster)) return 0;
  return roster.filter((entry) => {
    const phone = typeof entry?.phone === 'string' ? entry.phone : '';
    return phone.replace(/\D/g, '').length >= 10;
  }).length;
}

export function evaluateEdRosterGate(snapshot: EdRosterGateSnapshot): EdRosterGateResult {
  const seen = new Set<string>();
  const orgs: EdRosterGateOrg[] = [];
  for (const org of snapshot.orgsWithEdPatients ?? []) {
    if (!org?.organizationId || seen.has(org.organizationId)) continue;
    seen.add(org.organizationId);
    orgs.push(org);
  }
  const missing = orgs.filter((org) => !((snapshot.edRosterEntries ?? {})[org.organizationId] > 0));
  return { ok: missing.length === 0, orgsWithEdPatients: orgs.length, missing };
}

/** A name for people: the org's name, else a short id. */
export function edRosterGateOrgLabel(org: EdRosterGateOrg): string {
  const name = (org.name ?? '').replace(/\s+/g, ' ').trim();
  return name || `organization ${org.organizationId.slice(0, 8)}`;
}

/**
 * The Admin console banner (brand rule: no em dashes). Null when every org is
 * covered.
 */
export function edRosterBannerText(missing: readonly EdRosterGateOrg[]): string | null {
  if (missing.length === 0) return null;
  const names = missing.map(edRosterGateOrgLabel).join(', ');
  return `ED alerts page nobody for: ${names}. Add someone in '${ED_ROSTER_CARD_TITLE}'.`;
}

/** The deploy check's lines (stdout). One OK line, or a WARNING block. */
export function edRosterGateReportLines(result: EdRosterGateResult): string[] {
  if (result.ok) {
    return [
      `ED roster gate: OK (${result.orgsWithEdPatients} organization(s) with ED patients, each has someone on its ED roster).`,
    ];
  }
  return [
    `WARNING: ED roster gate: ED alerts page NOBODY for ${result.missing.length} of ${result.orgsWithEdPatients} organization(s) with ED patients:`,
    ...result.missing.map((org) => `  - ${edRosterGateOrgLabel(org)} (${org.organizationId})`),
    `  Fix: Admin console, '${ED_ROSTER_CARD_TITLE}': add at least one person for each organization above before any ED patient is called or texted.`,
  ];
}

/**
 * Validate a snapshot read from a JSON file (the deploy check's input). Null
 * when it is not a snapshot.
 */
export function parseEdRosterGateSnapshot(raw: unknown): EdRosterGateSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.orgsWithEdPatients)) return null;
  const orgs: EdRosterGateOrg[] = [];
  for (const entry of value.orgsWithEdPatients) {
    const org = (entry ?? {}) as Record<string, unknown>;
    if (typeof org.organizationId !== 'string' || !org.organizationId.trim()) return null;
    orgs.push({
      organizationId: org.organizationId.trim(),
      name: typeof org.name === 'string' ? org.name : null,
    });
  }
  const entries: Record<string, number> = {};
  const rawEntries = value.edRosterEntries;
  if (rawEntries !== undefined) {
    if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) return null;
    for (const [orgId, count] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null;
      entries[orgId] = Math.floor(count);
    }
  }
  return { orgsWithEdPatients: orgs, edRosterEntries: entries };
}
