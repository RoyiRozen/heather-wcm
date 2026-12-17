import { createLogger } from '../../../common/src/logger';
import { db, llmUsageEvents, type NewLlmUsageEvent } from '../db';

const logger = createLogger('llm-usage-repository');

/**
 * llm_usage_events (0115). Insert-only from the API's usage sink; read by
 * scripts/report-llm-cost.ts. Counts and ids only.
 */
export const llmUsageRepository = {
  async createMany(rows: NewLlmUsageEvent[]): Promise<void> {
    if (rows.length === 0) return;
    await db.insert(llmUsageEvents).values(rows);
  },

  /** Never throws; returns the error so the sink can decide to stand down. */
  async safeCreateMany(rows: NewLlmUsageEvent[]): Promise<unknown | null> {
    try {
      await this.createMany(rows);
      return null;
    } catch (error) {
      logger.warn('Failed to write LLM usage events (dropped)', {
        rows: rows.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return error;
    }
  },
};
