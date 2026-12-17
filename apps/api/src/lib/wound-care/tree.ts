/**
 * Loader for the wound first-contact decision tree (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * Same review gate as `loadWoundPathway`: validation errors throw with every
 * error listed; an unsigned tree (`reviewedBy: null`) throws unless the caller
 * passes `allowUnreviewed: true`, in which case the result is stamped
 * `draft: true` so every surface that uses it can say it is not approved. Only
 * the sites allowed to run unsigned content (`sites.ts`) pass `allowUnreviewed`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  validateWoundTree,
  type WoundTree,
} from '../../../../../packages/triage/src/wound-first-contact-tree';

/**
 * The repo root, seen from this folder. From source it is five levels up. The
 * server runs the compiled copy (`dist/apps/api/src/lib/wound-care`), where five
 * levels up is `dist/`, and tsc does not copy `config/` or `clinical/` there, so
 * go one level further. Same idea as `wound-pathway.ts`. Without this the
 * deployed server could not read the sites file or the tree, and wound care was
 * refused for every org.
 */
export function resolveWoundCareRepoRoot(
  dir: string,
  exists: (path: string) => boolean = existsSync
): string {
  const fromSource = resolve(dir, '../../../../..');
  if (exists(resolve(fromSource, 'clinical/wound_first_contact_tree.v1.json'))) return fromSource;
  return resolve(fromSource, '..');
}

export const WOUND_CARE_REPO_ROOT = resolveWoundCareRepoRoot(__dirname);
export const WOUND_TREE_PATH = resolve(WOUND_CARE_REPO_ROOT, 'clinical/wound_first_contact_tree.v1.json');

export function loadWoundTree(opts: { allowUnreviewed: boolean; path?: string }): WoundTree {
  const raw = JSON.parse(readFileSync(opts.path ?? WOUND_TREE_PATH, 'utf8')) as unknown;
  const result = validateWoundTree(raw);
  if (!result.ok) {
    throw new Error(`wound_first_contact_tree is invalid:\n${result.errors.join('\n')}`);
  }
  const signed = typeof result.tree.reviewedBy === 'string' && result.tree.reviewedBy.trim().length > 0;
  if (signed) return result.tree;
  if (!opts.allowUnreviewed) {
    throw new Error('wound_first_contact_tree has not been signed by a clinician (reviewedBy is null)');
  }
  return { ...result.tree, draft: true };
}
