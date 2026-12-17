/**
 * Which sites may run the ED wound care protocol, and with what content
 * (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * `config/wound-care-sites.json` maps an org slug to the pathway and the tree
 * it uses. The tree and the pathway are unsigned (`reviewedBy: null`), so the
 * production loaders refuse them; `allowUnreviewed` in the config is honored
 * ONLY for the orgs in WOUND_CARE_UNSIGNED_ORGS (`demo`, plus `wcm` and
 * `northwell-lenox-hill` by Royi's decisions on 2026-09-27 to run the unsigned
 * draft there). Any other listed org gets null until a clinician signs both files.
 *
 * Never throws. Null = the protocol is not available for this org: flag off,
 * org unlisted, or a loader refused. Results are cached per process and slug.
 * Logs say why (slug only, never patient data).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLogger } from '../../../../../packages/common/src/logger';
import { isFeatureEnabled } from '../feature-flags';
import { loadWoundPathway } from '../wound-pathway';
import type { WoundPathway } from '../wound-pathway-types';
import type { WoundTree } from '../../../../../packages/triage/src/wound-first-contact-tree';
import { loadWoundTree, WOUND_CARE_REPO_ROOT } from './tree';

const logger = createLogger('wound-care-sites');

const REPO_ROOT = WOUND_CARE_REPO_ROOT;
export const WOUND_CARE_SITES_PATH = resolve(REPO_ROOT, 'config/wound-care-sites.json');

/**
 * The only orgs whose unsigned wound content may reach a patient. `wcm` and
 * `northwell-lenox-hill` were added 2026-09-27 without a clinical sign-off
 * (product decisions, Royi); the content stays stamped draft. Remove them here
 * once the files are signed.
 */
export const WOUND_CARE_UNSIGNED_ORGS: ReadonlySet<string> = new Set(['demo', 'wcm', 'northwell-lenox-hill']);

interface SiteEntry {
  pathway: string;
  tree: string;
  allowUnreviewed?: boolean;
}

export interface WoundCareSiteContent {
  pathway: WoundPathway;
  tree: WoundTree;
  /** True when either file is unsigned (WOUND_CARE_UNSIGNED_ORGS only). */
  draft: boolean;
}

const cache = new Map<string, WoundCareSiteContent | null>();

/** Test seam: forget cached results (config or flag changed). */
export function resetWoundCareSitesCache(): void {
  cache.clear();
}

function readSites(path: string): Record<string, SiteEntry> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { sites?: Record<string, SiteEntry> };
  return raw.sites ?? {};
}

export function loadWoundCareForOrg(
  orgSlug: string | null | undefined,
  opts: { sitesPath?: string } = {}
): WoundCareSiteContent | null {
  if (!isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) return null;
  if (!orgSlug) return null;
  const sitesPath = opts.sitesPath ?? WOUND_CARE_SITES_PATH;
  const cacheKey = `${sitesPath}::${orgSlug}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;

  let result: WoundCareSiteContent | null = null;
  try {
    const entry = readSites(sitesPath)[orgSlug];
    if (!entry) {
      logger.info('Wound care is not configured for this org', { orgSlug });
    } else {
      const allowUnreviewed = WOUND_CARE_UNSIGNED_ORGS.has(orgSlug) && entry.allowUnreviewed === true;
      const pathway = loadWoundPathway({ allowUnreviewed, path: resolve(REPO_ROOT, entry.pathway) });
      const tree = loadWoundTree({ allowUnreviewed, path: resolve(REPO_ROOT, entry.tree) });
      result = { pathway, tree, draft: Boolean(pathway.draft || tree.draft) };
    }
  } catch (error) {
    logger.warn('Wound care content refused for this org', {
      orgSlug,
      error: error instanceof Error ? error.message.split('\n')[0] : String(error),
    });
    result = null;
  }
  cache.set(cacheKey, result);
  return result;
}
