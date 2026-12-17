/**
 * Build / change-control info (pilot P0-10).
 *
 * Every session artifact (transcript) is tagged with the git SHA and a
 * human-meaningful config version at creation time, so the study can attribute
 * behavior to an exact prompt/config revision (change control requirement) and
 * run before/after analyses across revisions.
 *
 * Resolution order:
 *   git SHA:        GIT_SHA → VERCEL_GIT_COMMIT_SHA → RAILWAY_GIT_COMMIT_SHA →
 *                   `git rev-parse HEAD` (dev only, cached) → 'unknown'
 *   config version: HEATHER_CONFIG_VERSION (set per change-control release) →
 *                   npm package version → 'unversioned'
 *
 * Values are resolved once and cached — this is called on every transcript
 * creation and must never add latency or throw.
 */

import { execSync } from 'child_process';

let cachedGitSha: string | null = null;
let cachedConfigVersion: string | null = null;

export function getGitSha(): string {
  if (cachedGitSha !== null) return cachedGitSha;

  const fromEnv =
    process.env.BUILD_SHA ||
    process.env.GIT_SHA ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.RAILWAY_GIT_COMMIT_SHA;

  if (fromEnv && fromEnv.trim()) {
    cachedGitSha = fromEnv.trim().slice(0, 40);
    return cachedGitSha;
  }

  // Dev fallback only — production platforms provide the env var above.
  if (process.env.NODE_ENV !== 'production') {
    try {
      cachedGitSha = execSync('git rev-parse HEAD', {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      })
        .toString()
        .trim()
        .slice(0, 40);
      return cachedGitSha;
    } catch {
      // fall through
    }
  }

  cachedGitSha = 'unknown';
  return cachedGitSha;
}

export function getConfigVersion(): string {
  if (cachedConfigVersion !== null) return cachedConfigVersion;

  const fromEnv = process.env.HEATHER_CONFIG_VERSION;
  if (fromEnv && fromEnv.trim()) {
    cachedConfigVersion = fromEnv.trim().slice(0, 100);
    return cachedConfigVersion;
  }

  cachedConfigVersion = (process.env.npm_package_version || 'unversioned').slice(0, 100);
  return cachedConfigVersion;
}

/** Convenience for tagging rows at creation time. */
export function buildInfoTags(): { gitSha: string; configVersion: string } {
  return { gitSha: getGitSha(), configVersion: getConfigVersion() };
}

export interface ReleaseIdentity {
  version: string;
  gitSha: string;
  builtAt: string;
}

function safeBuildValue(value: string | undefined, fallback: string, maxLength: number): string {
  const normalized = value?.trim();
  return (normalized || fallback).slice(0, maxLength);
}

/** Non-sensitive identity suitable for startup logs and health metadata. */
export function getReleaseIdentity(env: NodeJS.ProcessEnv = process.env): ReleaseIdentity {
  const gitSha = env === process.env
    ? getGitSha()
    : safeBuildValue(env.BUILD_SHA || env.GIT_SHA, 'unknown', 40);

  return {
    version: safeBuildValue(env.RELEASE_VERSION || env.npm_package_version, 'unversioned', 100),
    gitSha,
    builtAt: safeBuildValue(env.BUILD_TIME, 'unknown', 40),
  };
}
