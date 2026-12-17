/**
 * Settings whose NAME is wrong, so the server silently ignores them.
 *
 * Nov 2026: production carried a variable named " FEATURE_WOUND_CARE_PROTOCOL"
 * (a leading space, from a paste). The server reads the name without the space,
 * so the switch was off while the hosting dashboard showed it as set. Nothing
 * said so. This check finds two kinds of problem, by name only:
 *
 *   - whitespace (or an invisible character) anywhere in a variable's name
 *   - a FEATURE_* name the code does not know (a typo, or a retired flag)
 *
 * It never reads, logs or returns a VALUE. Other switch families (ED_*, VOICE_*)
 * have no single list to check against, so a typo there is not caught here.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import { featureFlagSnapshot } from './feature-flags';

const logger = createLogger('setting-name-check');

/**
 * FEATURE_* names the code reads directly, outside the typed FeatureFlag list.
 * A test scans the source tree and fails when a name is missing here.
 */
export const EXTRA_KNOWN_FEATURE_NAMES = [
  'FEATURE_CADENCE_RECOMMENDATIONS',
  'FEATURE_CONTACT_TIME_REASONING',
  'FEATURE_GRADUATION_HANDOFF',
  'FEATURE_PROTOCOL_ADAPTATION',
  'FEATURE_VOICE_STREAM_RESUME',
] as const;

export type SettingNameProblem = 'whitespace_in_name' | 'unknown_feature_name';

export interface SuspectSetting {
  /** The name exactly as stored, in double quotes so a stray space is visible. */
  shown: string;
  problem: SettingNameProblem;
  /** The known name it most likely stands for, when there is one. */
  looksLike: string | null;
  /** One plain sentence for the Admin banner and the boot log. */
  message: string;
}

export function knownFeatureNames(): Set<string> {
  return new Set<string>([...Object.keys(featureFlagSnapshot()), ...EXTRA_KNOWN_FEATURE_NAMES]);
}

// Whitespace, zero-width characters and the byte-order mark.
const STRAY = /[\s​-‍⁠﻿]/u;
const STRAY_ALL = /[\s​-‍⁠﻿]/gu;

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return prev[b.length];
}

function closestKnown(name: string, known: Set<string>): string | null {
  let best: string | null = null;
  let bestDistance = 3;
  for (const candidate of known) {
    const distance = editDistance(name, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** Pure: which of these variable NAMES have a problem. Sorted, so the output is stable. */
export function findSuspectSettingNames(names: readonly string[], known: Set<string>): SuspectSetting[] {
  const out: SuspectSetting[] = [];
  for (const name of [...names].sort()) {
    const shown = JSON.stringify(name);
    if (STRAY.test(name)) {
      const cleaned = name.replace(STRAY_ALL, '');
      const looksLike = cleaned.length > 0 ? cleaned : null;
      out.push({
        shown,
        problem: 'whitespace_in_name',
        looksLike,
        message: looksLike
          ? `${shown} has a space or hidden character in its name, so the server ignores it. The server reads ${looksLike}.`
          : `${shown} has a space or hidden character in its name, so the server ignores it.`,
      });
      continue;
    }
    if (name.startsWith('FEATURE_') && !known.has(name)) {
      const looksLike = closestKnown(name, known);
      out.push({
        shown,
        problem: 'unknown_feature_name',
        looksLike,
        message: looksLike
          ? `${shown} is not a switch the server knows, so it does nothing. Did you mean ${looksLike}?`
          : `${shown} is not a switch the server knows, so it does nothing.`,
      });
    }
  }
  return out;
}

export function checkSettingNames(env: NodeJS.ProcessEnv = process.env): SuspectSetting[] {
  return findSuspectSettingNames(Object.keys(env), knownFeatureNames());
}

export function settingNameBanner(problems: readonly SuspectSetting[]): string | null {
  if (problems.length === 0) return null;
  return problems.length === 1
    ? '1 setting on the server has a name problem and is being ignored.'
    : `${problems.length} settings on the server have a name problem and are being ignored.`;
}

/** Once at boot. Names only. Never throws. */
export function logSettingNameProblemsAtBoot(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const problems = checkSettingNames(env);
    if (problems.length === 0) return;
    logger.warn('Settings with a name problem are being ignored', {
      callflowEvent: 'settings.name_problem',
      count: problems.length,
      settings: problems.map((p) => ({ name: p.shown, problem: p.problem, looksLike: p.looksLike })),
    });
  } catch (error) {
    logger.warn('Setting name check failed (non-blocking)', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
