/**
 * Chat session state store (C4).
 *
 * Previously the public chat route kept session state in a module-level
 * `Map<string, ChatSession>`. That broke in two ways:
 *   - Sessions vanished on restart / in a second replica.
 *   - Rate-limit state was per-instance, so `30/min` silently scaled with
 *     replica count.
 *
 * This module persists session state in Redis (Upstash) with a 30-minute
 * sliding TTL. When Redis is not configured (local dev), we transparently
 * fall back to an in-memory Map. The fallback logs a loud warning at boot
 * (see redis.ts) so production misconfig is visible.
 */

import { getRedisClient } from './redis';
import type { PatientContext } from '../../../../packages/models/src/prompt-builder';
import type { PublicChatLanguage } from './chat-language';

export interface ChatSessionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatSessionRecord {
  id: string;
  patientId?: string;
  visitorId?: string;
  language: PublicChatLanguage;
  messages: ChatSessionMessage[];
  createdAt: string; // ISO
  lastActivityAt: string; // ISO
  transcriptId?: string;
  conversationId: string;
  userId?: string;
  experience: 'patient-chat';
  termsAcceptedAt: string; // ISO
  termsVersion: string;
  patientDisplayName?: string;
  patientContextSummary?: string;
  assistantPromptSummary?: string;
  patientContextForPrompt?: PatientContext;
  // Rolling per-session usage counters (H1 cost-DoS defense).
  tokenUsage?: {
    completionTokens: number;
  };
}

const SESSION_TTL_SECONDS = 30 * 60;

function sessionKey(sessionId: string): string {
  return `chat:session:${sessionId}`;
}

// Process-memory fallback (dev-only, see redis.ts).
const memoryStore = new Map<string, { record: ChatSessionRecord; expiresAt: number }>();

function memoryGet(id: string): ChatSessionRecord | null {
  const entry = memoryStore.get(id);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryStore.delete(id);
    return null;
  }
  return entry.record;
}

function memorySet(id: string, record: ChatSessionRecord): void {
  memoryStore.set(id, {
    record,
    expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000,
  });
}

function memoryDelete(id: string): void {
  memoryStore.delete(id);
}

export async function getChatSession(sessionId: string): Promise<ChatSessionRecord | null> {
  const redis = getRedisClient();
  if (redis) {
    const raw = await redis.get<ChatSessionRecord>(sessionKey(sessionId));
    return raw ?? null;
  }
  return memoryGet(sessionId);
}

export async function setChatSession(record: ChatSessionRecord): Promise<void> {
  const redis = getRedisClient();
  if (redis) {
    await redis.set(sessionKey(record.id), record, { ex: SESSION_TTL_SECONDS });
    return;
  }
  memorySet(record.id, record);
}

export async function touchChatSession(record: ChatSessionRecord): Promise<void> {
  record.lastActivityAt = new Date().toISOString();
  await setChatSession(record);
}

export async function deleteChatSession(sessionId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis) {
    await redis.del(sessionKey(sessionId));
    return;
  }
  memoryDelete(sessionId);
}

/**
 * Increment a per-session rolling token counter. Used by the /message handler
 * to enforce a per-session 24h completion budget (H1).
 */
export async function incrementSessionTokenUsage(
  sessionId: string,
  tokens: number,
  windowSeconds = 24 * 60 * 60
): Promise<number> {
  const redis = getRedisClient();
  const key = `chat:tokens:${sessionId}`;
  if (redis) {
    const next = (await redis.incrby(key, tokens)) as number;
    // Reset TTL every time so the window rolls forward.
    await redis.expire(key, windowSeconds);
    return next;
  }
  const entry = memoryStore.get(key) as unknown as { count: number; expiresAt: number } | undefined;
  const now = Date.now();
  if (!entry || now > entry.expiresAt) {
    const fresh = { count: tokens, expiresAt: now + windowSeconds * 1000 };
    (memoryStore as unknown as Map<string, { count: number; expiresAt: number }>).set(key, fresh);
    return tokens;
  }
  entry.count += tokens;
  return entry.count;
}
