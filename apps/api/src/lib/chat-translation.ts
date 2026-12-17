import { createHash } from 'node:crypto';
import { createOpenAIClient } from '../../../../packages/models/src/openai-client';
import type { PublicChatLanguage } from './chat-language';

// Identical strings are translated once (LLM cost plan 1.8). In-process only,
// bounded and short-lived: keyed by sha256(text) + target language, oldest
// entry evicted first, entries expire after TRANSLATION_CACHE_TTL_MS.
const TRANSLATION_CACHE_MAX = 1000;
const TRANSLATION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const translationCache = new Map<string, { value: string; expiresAt: number }>();

function cacheKey(text: string, targetLanguage: PublicChatLanguage): string {
  return `${targetLanguage}:${createHash('sha256').update(text).digest('hex')}`;
}

function readCache(key: string, now: number): string | undefined {
  const hit = translationCache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= now) {
    translationCache.delete(key);
    return undefined;
  }
  // Refresh recency.
  translationCache.delete(key);
  translationCache.set(key, hit);
  return hit.value;
}

function writeCache(key: string, value: string, now: number): void {
  translationCache.delete(key);
  translationCache.set(key, { value, expiresAt: now + TRANSLATION_CACHE_TTL_MS });
  while (translationCache.size > TRANSLATION_CACHE_MAX) {
    const oldest = translationCache.keys().next().value;
    if (oldest === undefined) break;
    translationCache.delete(oldest);
  }
}

/** Test hook. */
export function clearChatTranslationCache(): void {
  translationCache.clear();
}

export async function translatePatientFacingTexts(options: {
  texts: string[];
  targetLanguage: PublicChatLanguage;
}): Promise<string[]> {
  const { texts, targetLanguage } = options;
  const normalizedTexts = texts.map((text) => text ?? '');

  if (normalizedTexts.every((text) => !text.trim())) {
    return normalizedTexts;
  }

  const now = Date.now();
  const results: Array<string | undefined> = normalizedTexts.map((text) =>
    text.trim() ? readCache(cacheKey(text, targetLanguage), now) : text
  );
  const missingIndexes = results.flatMap((value, index) => (value === undefined ? [index] : []));
  if (missingIndexes.length === 0) {
    return results as string[];
  }

  const translated = await translateUncached(
    missingIndexes.map((index) => normalizedTexts[index]),
    targetLanguage
  );
  missingIndexes.forEach((index, position) => {
    const value = translated[position];
    // null = the model gave no string for this entry: show the original, never cache it.
    results[index] = value ?? normalizedTexts[index];
    if (value !== null) writeCache(cacheKey(normalizedTexts[index], targetLanguage), value, now);
  });
  return results as string[];
}

async function translateUncached(
  normalizedTexts: string[],
  targetLanguage: PublicChatLanguage
): Promise<Array<string | null>> {
  const openaiClient = createOpenAIClient();
  const result = await openaiClient.chat({
    feature: 'chat_translation',
    maxTokens: 1200,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'You translate short patient-facing heart-failure support text between English, Spanish, and Simplified Chinese. Preserve tone, urgency, and meaning. Return strict JSON with a "translations" array in the same order.',
      },
      {
        role: 'user',
        content: JSON.stringify({
          targetLanguage,
          texts: normalizedTexts,
        }),
      },
    ],
  });

  const parsed = JSON.parse(result.message.content || '{}') as { translations?: string[] };
  if (!Array.isArray(parsed.translations) || parsed.translations.length !== normalizedTexts.length) {
    throw new Error('Translation response was malformed');
  }

  return parsed.translations.map((text) => (typeof text === 'string' ? text : null));
}
