import type { Request, Response } from 'express';
import { isWcmPilotRuntime } from './pilot-runtime';

const CANONICAL_DASHBOARD_ORIGINS = [
  'https://heart-connection.vercel.app',
  // MedComm production domain (.ai is the live site).
  'https://medcomm.ai',
  'https://www.medcomm.ai',
  // Legacy .app domain kept for any older clients still pointed at it.
  'https://medcomm.app',
  'https://www.medcomm.app',
];

const DEFAULT_VERCEL_PROJECT_SLUGS = [
  'heart-connection',
];

export const normalizeOrigin = (origin?: string | null): string | null => {
  if (!origin) return null;
  return origin.replace(/\/+$/, '');
};

function getAllowedOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const localOrigins = [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
  ];

  const productionOrigins = [
    env.BASE_URL,
    env.DASHBOARD_BASE_URL,
    env.VERCEL_URL ? `https://${env.VERCEL_URL}` : undefined,
    env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : undefined,
    env.VERCEL_PRODUCTION_URL ? `https://${env.VERCEL_PRODUCTION_URL}` : undefined,
    ...CANONICAL_DASHBOARD_ORIGINS,
  ];

  const extraOrigins = (env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const candidates = isWcmPilotRuntime(env)
    ? [env.BASE_URL, env.DASHBOARD_BASE_URL]
    : [...localOrigins, ...productionOrigins, ...extraOrigins];

  return new Set(
    candidates
      .map(normalizeOrigin)
      .filter((value): value is string => Boolean(value))
  );
}

function isLocalDevOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const isLocalHost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return isLocalHost && /^http:$/.test(url.protocol) && /^\d+$/.test(url.port);
  } catch {
    return false;
  }
}

function getAllowedVercelProjectSlugs(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.VERCEL_PROJECT_SLUGS || DEFAULT_VERCEL_PROJECT_SLUGS.join(','))
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Preview deployment origin matcher.
 *
 * SECURITY (Medium): the old wildcard `origin.startsWith('https://${slug}-')`
 * was used with `Access-Control-Allow-Credentials: true`. That meant *any*
 * site matching that prefix on Vercel would be allowed to make credentialed
 * requests to our API — and anyone can deploy a Vercel preview whose domain
 * starts with `heart-connection-`. We now:
 *   - Require the full Vercel preview host suffix `.vercel.app`.
 *   - Validate the middle segment against a strict charset.
 *   - Only match vercel.app origins (never arbitrary registered domains).
 */
const VERCEL_PREVIEW_REGEX = (slug: string): RegExp =>
  new RegExp(`^https://${slug.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}-[a-z0-9-]+\\.vercel\\.app$`, 'i');

function isKnownVercelOrigin(origin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const slugs = getAllowedVercelProjectSlugs(env);
  return slugs.some((slug) => (
    origin === `https://${slug}.vercel.app` ||
    VERCEL_PREVIEW_REGEX(slug).test(origin)
  ));
}

export function isCorsOriginAllowed(
  rawOrigin: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const origin = normalizeOrigin(rawOrigin);
  if (!origin) return false;
  if (getAllowedOrigins(env).has(origin)) return true;
  return !isWcmPilotRuntime(env) && (isKnownVercelOrigin(origin, env) || isLocalDevOrigin(origin));
}

export function applyCorsHeaders(req: Request, res: Response): void {
  const origin = normalizeOrigin(req.headers.origin);
  const isAllowed = isCorsOriginAllowed(origin);

  if (isAllowed && origin) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
    res.header('Access-Control-Allow-Credentials', 'true');
  }

  res.header(
    'Access-Control-Allow-Methods',
    'GET,POST,PUT,PATCH,DELETE,OPTIONS'
  );
  res.header(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] ||
    'Authorization,Content-Type,X-Requested-With'
  );
}
