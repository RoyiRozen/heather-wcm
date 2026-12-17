/**
 * Local Embeddings Module
 * Uses @xenova/transformers to run embeddings locally without API calls.
 * This eliminates the ~100-300ms OpenAI API latency for query embeddings.
 * 
 * Note: Uses dynamic import to avoid blocking server startup.
 */

import path from 'path';

// Model configuration
const EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';
const EMBEDDING_DIMENSIONS = 384;

/**
 * LOCAL_EMBEDDING_MODEL_DIR: a folder holding the model files
 * (`<dir>/Xenova/all-MiniLM-L6-v2/...`), set by Dockerfile.wcm. Set = load from
 * that folder only, no network. Unset = today's behavior (download and cache).
 */
export function resolveBundledModelDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.LOCAL_EMBEDDING_MODEL_DIR?.trim();
  if (!raw) return null;
  const dir = path.resolve(raw);
  // transformers.js joins localModelPath + model id with '/', so end with one.
  return dir.endsWith('/') || dir.endsWith('\\') ? dir : `${dir}/`;
}

export { EMBEDDING_MODEL as LOCAL_EMBEDDING_MODEL_ID };

// Singleton embedder instance (any type due to dynamic import)
let embedder: any = null;
let initializationPromise: Promise<void> | null = null;
let isInitialized = false;
let initializationFailed = false;

/**
 * Initialize the local embedding model.
 * This should be called during server startup to warm up the model.
 * Subsequent calls are no-ops.
 */
export async function initializeEmbedder(): Promise<void> {
  if (isInitialized) return;
  if (initializationFailed) {
    throw new Error('Embedder previously failed to initialize');
  }

  if (initializationPromise) {
    return initializationPromise;
  }

  initializationPromise = (async () => {
    try {
      console.info('[local-embeddings] Initializing local embedding model...');
      const startTime = Date.now();

      // Dynamic import to avoid blocking server startup
      // Use eval('import(...)') to prevent TypeScript/CJS from transforming it to require()
      const transformers = await (eval("import('@xenova/transformers')") as Promise<any>);

      const bundledModelDir = resolveBundledModelDir();
      if (bundledModelDir) {
        // WCM image (package E): the model files were downloaded when the image
        // was built. Read them from disk and never fetch from huggingface.co.
        transformers.env.localModelPath = bundledModelDir;
        transformers.env.allowLocalModels = true;
        transformers.env.allowRemoteModels = false;
      } else {
        // Everywhere else (unchanged): download once into the cache directory.
        transformers.env.cacheDir = path.resolve(process.cwd(), 'tmp', 'transformers-cache');
      }

      // Initialize the pipeline
      embedder = await transformers.pipeline('feature-extraction', EMBEDDING_MODEL);

      const duration = Date.now() - startTime;
      console.info(`[local-embeddings] Model loaded in ${duration}ms`);
      isInitialized = true;
    } catch (error) {
      console.error('[local-embeddings] Failed to initialize embedder:', error);
      initializationFailed = true;
      initializationPromise = null;
      throw error;
    }
  })();

  return initializationPromise;
}

/**
 * Generate embedding for a text string using the local model.
 * @param text - The text to embed
 * @returns Array of numbers representing the embedding vector
 */
export async function embedLocal(text: string): Promise<number[]> {
  // Ensure model is initialized
  if (!embedder && !initializationFailed) {
    await initializeEmbedder();
  }

  if (!embedder) {
    throw new Error('Embedder not available');
  }

  try {
    // Run the embedding with mean pooling and normalization
    const output = await embedder(text, {
      pooling: 'mean',
      normalize: true
    });

    // Convert tensor output to regular array
    // The output is a Tensor with a 'data' property containing Float32Array
    return Array.from(output.data as Float32Array);
  } catch (error) {
    console.error('[local-embeddings] Embedding failed:', error);
    throw error;
  }
}

/**
 * Batch embed multiple texts for efficiency.
 * @param texts - Array of texts to embed
 * @returns Array of embedding vectors
 */
export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  // For now, we process sequentially to avoid memory issues
  // Could be optimized with true batching if needed
  const embeddings: number[][] = [];

  for (const text of texts) {
    const embedding = await embedLocal(text);
    embeddings.push(embedding);
  }

  return embeddings;
}

/**
 * Check if the embedder is initialized and ready
 */
export function isEmbedderReady(): boolean {
  return isInitialized && embedder !== null;
}

/**
 * Check if the embedder failed to initialize
 */
export function didEmbedderFail(): boolean {
  return initializationFailed;
}

/**
 * Get the embedding dimensions for the local model
 */
export function getEmbeddingDimensions(): number {
  return EMBEDDING_DIMENSIONS;
}

/**
 * Cleanup the embedder (useful for tests or graceful shutdown)
 */
export async function cleanupEmbedder(): Promise<void> {
  embedder = null;
  isInitialized = false;
  initializationFailed = false;
  initializationPromise = null;
  console.info('[local-embeddings] Embedder cleaned up');
}
