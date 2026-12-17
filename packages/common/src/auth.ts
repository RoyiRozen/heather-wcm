/**
 * Authentication Utilities
 * JWT token generation and password hashing
 */

import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { createLogger } from './logger';

const logger = createLogger('auth');

/** Used only for local development and tests, never on a deployed server. */
const DEV_ONLY_JWT_SECRET = 'medcomm-local-development-only-jwt-secret';

/**
 * The secret behind login tokens and every signed callback URL.
 *
 * Security review 2026-11-16: a missing JWT_SECRET used to fall back to a
 * string published in this repository, which let anyone mint a valid admin
 * token. On a deployed server (NODE_ENV=production, Railway, Vercel, or the
 * wcm-pilot profile) a missing secret now throws, so nothing is signed or
 * accepted; locally and in tests a development-only value is used.
 */
export function getJwtSecret(): string {
  // Nov 23, 2026 (code review): the value is used EXACTLY as stored, as before
  // this change; only the emptiness test ignores whitespace. Trimming it would
  // change the effective secret if the stored value carries a stray space or
  // newline, signing every user out and breaking callback tokens across the
  // deploy's drain.
  const secret = process.env.JWT_SECRET;
  if (secret && secret.trim()) return secret;
  const deployed =
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.RAILWAY_ENVIRONMENT) ||
    Boolean(process.env.VERCEL) ||
    process.env.MEDCOMM_RUNTIME_PROFILE === 'wcm-pilot';
  if (deployed) {
    throw new Error('JWT_SECRET is not set; refusing to sign or verify tokens');
  }
  return DEV_ONLY_JWT_SECRET;
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

export interface JWTPayload {
  userId: string;
  email: string;
  role: string;
}

/**
 * Hash a password using bcrypt
 */
export async function hashPassword(password: string): Promise<string> {
  const saltRounds = 10;
  return bcrypt.hash(password, saltRounds);
}

/**
 * Verify a password against a hash
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/**
 * Generate a JWT token for a user
 */
export function generateToken(payload: JWTPayload): string {
  return jwt.sign(payload, getJwtSecret(), {
    expiresIn: JWT_EXPIRES_IN,
  } as jwt.SignOptions);
}

/**
 * Verify and decode a JWT token
 */
export function verifyToken(token: string): JWTPayload | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as JWTPayload;
    return decoded;
  } catch (error) {
    logger.warn('Invalid JWT token', { error: error instanceof Error ? error.message : 'Unknown error' });
    return null;
  }
}

/**
 * Extract token from Authorization header
 */
export function extractTokenFromHeader(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    return null;
  }
  
  return parts[1];
}

