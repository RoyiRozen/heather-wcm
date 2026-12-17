/**
 * Semantic half of the ED knowledge bank's hybrid search.
 *
 * Keyword matching alone found the right entry for 8 of 31 answerable patient
 * questions in the labelled set (retrieval-eval-set.ts); keyword + local
 * MiniLM at cosine ≥ 0.35 found 20 of 31, with 0 of 10 should-be-gap
 * questions wrongly answered (npm run ed-kb:retrieval-eval, 2026-09-22).
 *
 * Runs IN-PROCESS (@xenova/transformers, the model packages/models already
 * uses): no patient text leaves the server, no API credits, ~5–10 ms per
 * question once warm. Never blocks a live turn: until the index is warm, or on
 * any error or timeout, the caller gets null and keeps keyword matching.
 *
 * Kill switch: ED_KB_SEMANTIC_SEARCH=false. Threshold: ED_KB_SEMANTIC_MIN.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { kbEntries } from './grounded-answer';
import { loadEdKnowledgeBank } from './index';

const logger = createLogger('ed-knowledge-semantic');

export const ED_KB_EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';
export const DEFAULT_SEMANTIC_MIN = 0.35;
const DEFAULT_TIMEOUT_MS = 250;
const MAX_CACHED_TEXTS = 20_000;

export interface EmbeddingProvider {
  readonly name: string;
  /** Unit-length vectors (cosine = dot product). */
  embed(text: string): Promise<Float32Array | number[]>;
}

/** The repo's local MiniLM (packages/models/src/local-embeddings.ts). */
export const localMiniLmProvider: EmbeddingProvider = {
  name: ED_KB_EMBEDDING_MODEL,
  async embed(text: string) {
    const mod = await import('../../../../../packages/models/src/local-embeddings');
    return mod.embedLocal(text);
  },
};

export function semanticSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.ED_KB_SEMANTIC_SEARCH ?? '').trim().toLowerCase() !== 'false';
}

export function semanticMin(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.ED_KB_SEMANTIC_MIN);
  return Number.isFinite(v) && v > 0 && v < 1 ? v : DEFAULT_SEMANTIC_MIN;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Text → vector cache for one provider. The bank corpus is embedded once
 * (`warm`); a patient's discharge lines are embedded on first use and reused.
 */
export class SemanticIndex {
  private vectors = new Map<string, ArrayLike<number>>();
  private warmPromise: Promise<void> | null = null;
  private warmed = false;
  private failed = false;

  constructor(private readonly provider: EmbeddingProvider) {}

  get providerName(): string {
    return this.provider.name;
  }

  isWarm(): boolean {
    return this.warmed;
  }

  /** Embed every bank entry once. Safe to call repeatedly; never throws. */
  warm(texts?: string[]): Promise<void> {
    if (this.warmPromise) return this.warmPromise;
    this.warmPromise = (async () => {
      const started = Date.now();
      try {
        const corpus = texts ?? bankCorpus();
        for (const t of corpus) await this.vectorFor(t);
        this.warmed = true;
        logger.info('ED knowledge semantic index warm', { entries: corpus.length, ms: Date.now() - started, model: this.provider.name });
      } catch (error) {
        this.failed = true;
        logger.warn('ED knowledge semantic index failed to warm; keyword matching only', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return this.warmPromise;
  }

  private async vectorFor(text: string): Promise<ArrayLike<number>> {
    const hit = this.vectors.get(text);
    if (hit) return hit;
    const v = await this.provider.embed(text);
    if (this.vectors.size >= MAX_CACHED_TEXTS) this.vectors.clear();
    this.vectors.set(text, v);
    return v;
  }

  /**
   * A scorer for one question over the bank corpus plus `extraTexts` (the
   * patient's discharge lines). Null when not warm, failed, or over budget —
   * the caller then uses keyword matching alone.
   */
  async scorerFor(question: string, extraTexts: string[] = [], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<((text: string) => number | undefined) | null> {
    if (!this.warmed || this.failed) {
      if (!this.warmPromise) void this.warm();
      return null;
    }
    const work = (async () => {
      const q = await this.provider.embed(question);
      for (const t of extraTexts) await this.vectorFor(t);
      return (text: string) => {
        const v = this.vectors.get(text);
        return v ? dot(q, v) : undefined;
      };
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } catch (error) {
      logger.warn('ED knowledge semantic scoring failed; keyword only for this question', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** Every text the grounded-answer policy can return from the bank. */
export function bankCorpus(): string[] {
  const bank = loadEdKnowledgeBank();
  if (!bank) return [];
  const texts = [
    ...bank.conditions.flatMap((c) => kbEntries(c).map((e) => e.text)),
    ...bank.global.universalMedicationAdvice.map((e) => e.text),
    ...bank.global.universalFollowUpGuidance.map((e) => e.text),
  ];
  return [...new Set(texts)];
}

let sharedIndex: SemanticIndex | null = null;

/** The process-wide index (local MiniLM). */
export function edKnowledgeSemanticIndex(): SemanticIndex {
  if (!sharedIndex) sharedIndex = new SemanticIndex(localMiniLmProvider);
  return sharedIndex;
}

/** Test seam. */
export function setEdKnowledgeSemanticIndex(index: SemanticIndex | null): void {
  sharedIndex = index;
}

/**
 * Warm at server start so the first patient question is not the one that pays
 * the ~1 s model load + corpus embedding. Fire-and-forget; no-op when the
 * knowledge bank or semantic search is off.
 */
export function warmEdKnowledgeSemanticIndex(enabled: boolean): void {
  if (!enabled || !semanticSearchEnabled()) return;
  void edKnowledgeSemanticIndex().warm();
}
