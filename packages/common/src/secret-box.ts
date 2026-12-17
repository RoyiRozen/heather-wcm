/**
 * Secret box — symmetric encryption for secrets at rest (connector OAuth /
 * personal tokens in consumer_connections, migration 0079).
 *
 * AES-256-GCM with a random 96-bit IV per message and the auth tag stored in
 * the envelope, so a stored value is tamper-evident as well as confidential.
 * The envelope is versioned (`v1:`) so a future key rotation or algorithm
 * change can decrypt old rows while writing new ones.
 *
 *   envelope := "v1:" + base64(iv) + ":" + base64(tag) + ":" + base64(ciphertext)
 *
 * Key source: CONNECTOR_TOKEN_ENCRYPTION_KEY — exactly 32 bytes, given as 64
 * hex chars or 44-char base64. There is deliberately NO fallback (not to
 * JWT_SECRET, not to a dev default): if the key is missing, encrypt() and
 * decrypt() throw `SecretBoxKeyError`, so a connection can never be persisted
 * in the clear because an env var was forgotten. Callers that need to be
 * lenient (health checks, status endpoints) should use `isSecretBoxConfigured()`.
 *
 * Node's built-in crypto only — no new dependency.
 */

import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

export const SECRET_BOX_KEY_ENV = 'CONNECTOR_TOKEN_ENCRYPTION_KEY';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v1';

export class SecretBoxKeyError extends Error {
  readonly code = 'SECRET_BOX_KEY';
  constructor(message: string) {
    super(message);
    this.name = 'SecretBoxKeyError';
  }
}

export class SecretBoxDecryptError extends Error {
  readonly code = 'SECRET_BOX_DECRYPT';
  constructor(message: string) {
    super(message);
    this.name = 'SecretBoxDecryptError';
  }
}

/** Parse a 32-byte key from hex (64 chars) or base64 (44 chars). */
export function parseSecretBoxKey(raw: string | undefined | null): Buffer | null {
  const value = raw?.trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex');
  }
  try {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === KEY_BYTES) return decoded;
  } catch {
    // fall through
  }
  return null;
}

function loadKey(explicit?: Buffer): Buffer {
  if (explicit) {
    if (explicit.length !== KEY_BYTES) {
      throw new SecretBoxKeyError(`secret-box key must be ${KEY_BYTES} bytes`);
    }
    return explicit;
  }
  const raw = process.env[SECRET_BOX_KEY_ENV];
  const key = parseSecretBoxKey(raw);
  if (!key) {
    throw new SecretBoxKeyError(
      raw
        ? `${SECRET_BOX_KEY_ENV} must be 32 bytes as 64 hex chars or 44-char base64`
        : `${SECRET_BOX_KEY_ENV} is not set — refusing to store secrets in the clear`
    );
  }
  return key;
}

/** True when a valid key is configured (for readiness/status checks). */
export function isSecretBoxConfigured(): boolean {
  return parseSecretBoxKey(process.env[SECRET_BOX_KEY_ENV]) !== null;
}

/** Generate a fresh key in the hex form the env var expects. */
export function generateSecretBoxKeyHex(): string {
  return randomBytes(KEY_BYTES).toString('hex');
}

/**
 * Encrypt a UTF-8 string. Returns the versioned envelope. Each call uses a
 * fresh random IV, so encrypting the same plaintext twice yields different
 * envelopes (never compare envelopes for equality — decrypt and compare).
 */
export function encryptSecret(plaintext: string, opts?: { key?: Buffer }): string {
  const key = loadKey(opts?.key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(
    ':'
  );
}

/** True when the string looks like something encryptSecret produced. */
export function isSecretEnvelope(value: string | null | undefined): boolean {
  if (!value) return false;
  const parts = value.split(':');
  return parts.length === 4 && parts[0] === VERSION;
}

/**
 * Decrypt an envelope produced by encryptSecret. Throws SecretBoxDecryptError
 * on a malformed envelope, wrong key, or tampered ciphertext (GCM tag check).
 */
export function decryptSecret(envelope: string, opts?: { key?: Buffer }): string {
  const parts = envelope.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new SecretBoxDecryptError('malformed secret envelope');
  }
  const key = loadKey(opts?.key);
  const [, ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new SecretBoxDecryptError('malformed secret envelope');
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new SecretBoxDecryptError('secret envelope failed authentication (wrong key or tampered)');
  }
}

/** Constant-time string comparison (for verification codes, not tokens). */
export function secretsEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
