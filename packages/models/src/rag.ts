/**
 * Clinical Knowledge RAG with Local Embeddings
 * 
 * Optimized for low-latency real-time voice conversations:
 * - Uses local embeddings via @xenova/transformers (eliminates API latency)
 * - Pre-computes embeddings for common clinical queries
 * - Enhanced LRU cache with longer TTL for clinical knowledge
 * - Falls back to OpenAI embeddings if configured
 *
 * Storage: tmp/knowledge-index.json
 */

import fs from 'fs';
import path from 'path';
import OpenAI from 'openai';
import { getOpenAiSdkOptions } from '../../common/src/region-config';
import { embedLocal, initializeEmbedder, isEmbedderReady, embedBatch } from './local-embeddings';

type Embedding = number[];

export interface KnowledgeChunk {
  id: string;
  text: string;
  source: string;
  embedding: Embedding;
}

// Resolve index path relative to repo root (this file is at packages/models/src/rag.ts)
// Using __dirname for CommonJS compatibility
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const INDEX_DIR = path.join(REPO_ROOT, 'tmp');
const INDEX_PATH = path.join(INDEX_DIR, 'knowledge-index.json');
const OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';

// Enhanced cache configuration for clinical knowledge (rarely changes)
interface CacheEntry {
  result: string;
  timestamp: number;
}

const queryCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (clinical knowledge rarely changes)
const MAX_CACHE_SIZE = 500; // Increased from 100

// Pre-computed query embeddings for common clinical questions
interface PreComputedQuery {
  query: string;
  embedding: Embedding;
}

const preComputedQueries: PreComputedQuery[] = [];
let preComputedInitialized = false;

// Common heart failure queries to pre-embed for instant retrieval
const COMMON_CLINICAL_QUERIES = [
  // Symptoms and warning signs
  'weight gain symptoms heart failure',
  'shortness of breath what to do',
  'swelling legs ankles feet edema',
  'fluid retention symptoms',
  'heart failure warning signs emergency',
  'chest pain when to call doctor',
  'fatigue tiredness heart failure',
  'dizziness lightheadedness heart failure',
  'coughing wheezing heart failure',
  'trouble breathing lying down',

  // Medications
  'medication side effects heart failure',
  'blood pressure medication',
  'diuretic water pill side effects',
  'beta blocker side effects',
  'ACE inhibitor ARB medications',
  'when to take heart medications',
  'missed dose what to do',

  // Diet and lifestyle
  'low sodium diet guidelines',
  'how much salt per day limit',
  'foods to avoid heart failure',
  'exercise recommendations heart failure',
  'physical activity guidelines',
  'alcohol restrictions heart failure',
  'fluid intake limit daily',

  // Monitoring and self-care
  'daily weight monitoring how to',
  'when to call doctor heart failure',
  'ejection fraction explained meaning',
  'blood pressure monitoring home',
  'heart rate pulse monitoring',

  // General information
  'what is heart failure definition',
  'types of heart failure explained',
  'heart failure prognosis outlook',
  'living with heart failure tips',
];

// Similarity threshold for matching pre-computed queries
const PRECOMPUTE_SIMILARITY_THRESHOLD = 0.75;

// Check if we should use OpenAI embeddings (fallback mode)
function shouldUseOpenAI(): boolean {
  return process.env.RAG_USE_OPENAI_EMBEDDINGS === 'true';
}

function getFromCache(key: string): string | null {
  const entry = queryCache.get(key);
  if (!entry) return null;

  if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
    queryCache.delete(key);
    return null;
  }

  // LRU behavior: refresh access order
  queryCache.delete(key);
  queryCache.set(key, entry);

  return entry.result;
}

function setCache(key: string, result: string) {
  if (queryCache.size >= MAX_CACHE_SIZE) {
    // Remove oldest (first) entry
    const firstKey = queryCache.keys().next().value;
    if (firstKey) queryCache.delete(firstKey);
  }

  queryCache.set(key, {
    result,
    timestamp: Date.now(),
  });
}

function ensureDirExists(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadIndex(): KnowledgeChunk[] {
  try {
    if (fs.existsSync(INDEX_PATH)) {
      const raw = fs.readFileSync(INDEX_PATH, 'utf-8');
      return JSON.parse(raw);
    }
  } catch {
    // fallthrough
  }
  return [];
}

function saveIndex(chunks: KnowledgeChunk[]) {
  ensureDirExists(INDEX_DIR);
  fs.writeFileSync(INDEX_PATH, JSON.stringify(chunks, null, 2), 'utf-8');
}

function chunkText(text: string, chunkSize = 800, overlap = 100): string[] {
  const clean = text.replace(/\r/g, '').trim();
  if (clean.length <= chunkSize) return [clean];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    const end = Math.min(clean.length, start + chunkSize);
    chunks.push(clean.slice(start, end));
    if (end === clean.length) break;
    start = end - overlap;
  }
  return chunks;
}

function cosineSimilarity(a: Embedding, b: Embedding): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb) || 1e-9;
  return dot / denom;
}

/**
 * Initialize the RAG system with local embeddings and pre-computed queries.
 * Should be called during server startup.
 */
export async function initializeRAG(): Promise<void> {
  console.info('[rag] Initializing RAG system...');
  const startTime = Date.now();

  try {
    // Initialize local embedder
    await initializeEmbedder();

    // Pre-compute common query embeddings
    await preComputeCommonQueries();

    const duration = Date.now() - startTime;
    console.info(`[rag] RAG system initialized in ${duration}ms`, {
      preComputedQueries: preComputedQueries.length,
      cacheSize: MAX_CACHE_SIZE,
      cacheTTLHours: CACHE_TTL_MS / (60 * 60 * 1000),
    });
  } catch (error) {
    console.error('[rag] Failed to initialize RAG system:', error);
    console.warn('[rag] Falling back to OpenAI embeddings');
  }
}

/**
 * Pre-compute embeddings for common clinical queries.
 * This enables instant retrieval for frequent questions.
 */
export async function preComputeCommonQueries(): Promise<void> {
  if (preComputedInitialized) {
    console.info('[rag] Pre-computed queries already initialized');
    return;
  }

  console.info('[rag] Pre-computing common query embeddings...');
  const startTime = Date.now();

  try {
    // Use batch embedding for efficiency
    const embeddings = await embedBatch(COMMON_CLINICAL_QUERIES);

    for (let i = 0; i < COMMON_CLINICAL_QUERIES.length; i++) {
      preComputedQueries.push({
        query: COMMON_CLINICAL_QUERIES[i],
        embedding: embeddings[i],
      });
    }

    preComputedInitialized = true;
    const duration = Date.now() - startTime;
    console.info(`[rag] Pre-computed ${preComputedQueries.length} query embeddings in ${duration}ms`);
  } catch (error) {
    console.error('[rag] Failed to pre-compute queries:', error);
    // Continue without pre-computed queries
  }
}

/**
 * Find a similar pre-computed query embedding for a given query.
 * Returns null if no sufficiently similar query is found.
 */
function findSimilarPreComputedQuery(queryEmbedding: Embedding): PreComputedQuery | null {
  if (preComputedQueries.length === 0) return null;

  let bestMatch: PreComputedQuery | null = null;
  let bestScore = 0;

  for (const preComputed of preComputedQueries) {
    const score = cosineSimilarity(queryEmbedding, preComputed.embedding);
    if (score > bestScore && score >= PRECOMPUTE_SIMILARITY_THRESHOLD) {
      bestScore = score;
      bestMatch = preComputed;
    }
  }

  if (bestMatch) {
    console.info('[rag] Found similar pre-computed query', {
      matched: bestMatch.query.substring(0, 50),
      similarity: Number(bestScore.toFixed(3)),
    });
  }

  return bestMatch;
}

/**
 * Get embedding for text using local model or OpenAI fallback.
 */
async function getEmbedding(text: string): Promise<Embedding> {
  // Use OpenAI if explicitly configured or if local embedder isn't ready
  if (shouldUseOpenAI() || !isEmbedderReady()) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('No embedding method available: local embedder not ready and no OPENAI_API_KEY');
    }

    const client = new OpenAI(getOpenAiSdkOptions(apiKey));
    const response = await client.embeddings.create({
      model: OPENAI_EMBEDDING_MODEL,
      input: text,
    });
    return response.data[0].embedding as unknown as number[];
  }

  // Use local embeddings (fast, no API call)
  return await embedLocal(text);
}

/**
 * Index knowledge from a directory using local embeddings.
 * This is faster and doesn't require OpenAI API calls.
 */
export async function indexKnowledgeFromDir(dirPath: string) {
  console.info('[rag] Starting knowledge indexing from:', dirPath);

  // Ensure local embedder is initialized
  if (!isEmbedderReady()) {
    await initializeEmbedder();
  }

  const entries = fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : [];
  const files = entries
    .filter((f) => f.endsWith('.md') || f.endsWith('.txt'))
    .map((f) => path.join(dirPath, f));

  if (files.length === 0) {
    console.warn('[rag] No .md or .txt files found in:', dirPath);
    return { count: 0, path: INDEX_PATH };
  }

  console.info('[rag] Found files to index:', files.map(f => path.basename(f)));

  const allChunks: KnowledgeChunk[] = [];
  let totalChunks = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf-8');
    const chunks = chunkText(raw);
    console.info(`[rag] Processing ${path.basename(file)}: ${chunks.length} chunks`);

    for (let i = 0; i < chunks.length; i++) {
      const text = chunks[i];
      const id = `${path.basename(file)}::${i}`;

      try {
        const embedding = await getEmbedding(text);
        allChunks.push({
          id,
          text,
          source: path.basename(file),
          embedding,
        });
        totalChunks++;

        // Log progress every 10 chunks
        if (totalChunks % 10 === 0) {
          console.info(`[rag] Indexed ${totalChunks} chunks...`);
        }
      } catch (error) {
        console.error(`[rag] Failed to embed chunk ${id}:`, error);
      }
    }
  }

  saveIndex(allChunks);
  console.info(`[rag] Knowledge index saved: ${allChunks.length} chunks`);

  return { count: allChunks.length, path: INDEX_PATH };
}

/**
 * Retrieve relevant knowledge for a query.
 * Uses optimized flow: cache -> pre-computed -> local embedding -> vector search
 */
export async function retrieveKnowledge(query: string, topK = 3, patientContext?: string): Promise<string> {
  const startTime = Date.now();

  // Build enhanced query with patient context
  const enhancedQuery = patientContext
    ? `Patient information: ${patientContext}\n\nQuestion: ${query}`
    : query;

  const cacheKey = `rag:${enhancedQuery.trim().toLowerCase()}:${topK}`;

  // 1. Check result cache first (instant)
  const cachedResult = getFromCache(cacheKey);
  if (cachedResult) {
    console.info('[rag] Cache hit', {
      query: query.substring(0, 50),
      latencyMs: Date.now() - startTime,
    });
    return cachedResult;
  }

  // Load index
  const index = loadIndex();
  if (index.length === 0) {
    console.warn('[rag] No knowledge index found');
    return '';
  }

  // 2. Get query embedding
  let queryEmbedding: Embedding;
  let embeddingSource = 'computed';

  try {
    // First, compute embedding for the query
    queryEmbedding = await getEmbedding(enhancedQuery);

    // Check if we can use a pre-computed query with similar meaning
    const preComputed = findSimilarPreComputedQuery(queryEmbedding);
    if (preComputed) {
      // Use pre-computed embedding for potentially better matching
      queryEmbedding = preComputed.embedding;
      embeddingSource = 'pre-computed';
    }
  } catch (error) {
    console.error('[rag] Failed to get embedding:', error);
    return '';
  }

  if (patientContext) {
    console.info('[rag] Using patient context for RAG', {
      originalQuery: query.substring(0, 80),
      patientContext: patientContext.substring(0, 150),
    });
  }

  // 3. Vector search with cosine similarity
  const scored = index
    .map((c) => ({ c, score: cosineSimilarity(queryEmbedding, c.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(topK, index.length));

  const latencyMs = Date.now() - startTime;
  console.info('[rag] Retrieved knowledge', {
    queryPreview: query.substring(0, 80),
    hasPatientContext: !!patientContext,
    embeddingSource,
    latencyMs,
    results: scored.map(({ c, score }) => ({
      id: c.id,
      source: c.source,
      score: Number(score.toFixed(3)),
    })),
  });

  // Assemble results
  const assembled = scored
    .map(
      ({ c }, idx) =>
        `# Source ${idx + 1}: ${c.source}\n${c.text}`
    )
    .join('\n\n---\n\n');

  // 4. Store in cache for future requests
  setCache(cacheKey, assembled);

  return assembled;
}

/**
 * Clear the RAG cache.
 * Useful for testing or after knowledge base updates.
 */
export function clearCache(): void {
  queryCache.clear();
  console.info('[rag] Cache cleared');
}

/**
 * Get cache statistics for monitoring.
 */
export function getCacheStats(): { size: number; maxSize: number; ttlHours: number } {
  return {
    size: queryCache.size,
    maxSize: MAX_CACHE_SIZE,
    ttlHours: CACHE_TTL_MS / (60 * 60 * 1000),
  };
}

/**
 * Check if the RAG system is ready for queries.
 */
export function isRAGReady(): boolean {
  return isEmbedderReady() && preComputedInitialized;
}

// Re-export for convenience
export { initializeEmbedder } from './local-embeddings';
