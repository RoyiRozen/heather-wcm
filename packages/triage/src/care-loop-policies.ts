/**
 * Care loop timing policies (clinical/care_loop_policies.v1.json).
 *
 * THE REVIEW GATE, same contract as the wound pathway loader: every row ships
 * `reviewedBy: null`; `loadCareLoopPolicies` throws on unsigned rows unless the
 * caller says `allowUnreviewed: true`, and then stamps the result `draft: true`.
 *
 * Live call sites never call the loader directly — they call `policiesForOrg`,
 * which passes `allowUnreviewed: true` ONLY when the org is positively the demo
 * org (slug `demo`, the same lookup the demo dial guard uses). Any other org, a
 * null org, or a lookup failure gets the strict loader and therefore throws
 * until Brock signs the rows.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { CareLoopKind } from '../../storage/src/schema';
import { CARE_LOOP_KINDS } from '../../storage/src/schema';

export interface CareLoopPolicyRow {
  id: string;
  kind: CareLoopKind;
  /** 'default' | 'critical_start' | 'expedited' | a diagnosis route ('hf', 'ed'). */
  appliesTo: string;
  checkAfterHours: number;
  dueWithinHours: number;
  recheckEveryHours: number;
  maxChecks: number;
  overdueGraceHours: number;
  decisionWindowHours?: number;
  reviewedBy: string | null;
  source: string;
}

export interface CareLoopPolicies {
  version: string;
  rows: CareLoopPolicyRow[];
  /** True when any row is unsigned (only possible with allowUnreviewed). */
  draft: boolean;
}

const DEFAULT_PATH = resolve(__dirname, '../../../clinical/care_loop_policies.v1.json');

export function validateCareLoopPolicies(raw: unknown): { ok: true; policies: CareLoopPolicies } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const file = raw as { version?: unknown; rows?: unknown };
  if (!file || typeof file !== 'object' || !Array.isArray(file.rows)) {
    return { ok: false, errors: ['file must be an object with a rows array'] };
  }
  const ids = new Set<string>();
  const numeric = ['checkAfterHours', 'dueWithinHours', 'recheckEveryHours', 'maxChecks', 'overdueGraceHours'] as const;
  file.rows.forEach((row: Record<string, unknown>, i: number) => {
    const at = `rows[${i}]`;
    if (typeof row.id !== 'string' || !row.id) errors.push(`${at}.id is required`);
    else if (ids.has(row.id)) errors.push(`${at}.id "${row.id}" is duplicated`);
    else ids.add(row.id);
    if (!(CARE_LOOP_KINDS as readonly string[]).includes(row.kind as string)) errors.push(`${at}.kind is not a care loop kind`);
    if (typeof row.appliesTo !== 'string' || !row.appliesTo) errors.push(`${at}.appliesTo is required`);
    for (const key of numeric) {
      if (typeof row[key] !== 'number' || (row[key] as number) < 0) errors.push(`${at}.${key} must be a non-negative number`);
    }
    if (!('reviewedBy' in row)) errors.push(`${at}.reviewedBy: key must be present (null means unsigned draft)`);
    if (typeof row.source !== 'string' || !row.source) errors.push(`${at}.source is required`);
  });
  for (const kind of CARE_LOOP_KINDS) {
    if (!file.rows.some((r: Record<string, unknown>) => r.kind === kind && r.appliesTo === 'default')) {
      errors.push(`kind ${kind} has no 'default' row`);
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, policies: { version: String(file.version ?? 'v1'), rows: file.rows as CareLoopPolicyRow[], draft: false } };
}

export function loadCareLoopPolicies(opts: { allowUnreviewed: boolean; path?: string; raw?: unknown }): CareLoopPolicies {
  const raw = opts.raw ?? JSON.parse(readFileSync(opts.path ?? DEFAULT_PATH, 'utf8'));
  const result = validateCareLoopPolicies(raw);
  if (!result.ok) throw new Error(`care_loop_policies is invalid:\n${result.errors.join('\n')}`);
  const unsigned = result.policies.rows.filter((r) => r.reviewedBy === null).map((r) => r.id);
  if (unsigned.length > 0 && !opts.allowUnreviewed) {
    throw new Error(`care_loop_policies has ${unsigned.length} clinical row(s) no clinician has signed: ${unsigned.join(', ')}`);
  }
  return { ...result.policies, draft: unsigned.length > 0 };
}

/** Pure: the most specific row for a kind (first matching qualifier, else 'default'). */
export function policyFor(policies: CareLoopPolicies, kind: CareLoopKind, qualifiers: readonly string[] = []): CareLoopPolicyRow {
  for (const q of qualifiers) {
    const row = policies.rows.find((r) => r.kind === kind && r.appliesTo === q);
    if (row) return row;
  }
  const fallback = policies.rows.find((r) => r.kind === kind && r.appliesTo === 'default');
  if (!fallback) throw new Error(`care_loop_policies has no default row for ${kind}`);
  return fallback;
}

export type DemoOrgCheck = (organizationId: string | null | undefined) => Promise<boolean>;

async function defaultDemoOrgCheck(organizationId: string | null | undefined): Promise<boolean> {
  const { isDemoOrganizationId } = await import('../../storage/src/lib/outbound-dial-target');
  return isDemoOrganizationId(organizationId);
}

/**
 * The ONLY way live code gets policies. Unsigned rows are allowed only for the
 * demo org; everyone else gets the strict loader (which throws until signed).
 */
export async function policiesForOrg(
  organizationId: string | null | undefined,
  opts: { isDemoOrg?: DemoOrgCheck; path?: string } = {}
): Promise<CareLoopPolicies> {
  const isDemo = await (opts.isDemoOrg ?? defaultDemoOrgCheck)(organizationId);
  return loadCareLoopPolicies({ allowUnreviewed: isDemo, path: opts.path });
}
