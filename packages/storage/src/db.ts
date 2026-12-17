/**
 * Database connection and query client
 */

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('database');

// Validate DATABASE_URL
if (!process.env.DATABASE_URL) {
  logger.error('DATABASE_URL environment variable is not set!');
  logger.error('Please set DATABASE_URL in your .env file');
  logger.error('Example: DATABASE_URL=postgresql://user:password@localhost:5432/dbname');
}

// Create PostgreSQL connection pool
// Note: Neon serverless may take 10-15 seconds to wake from suspended state
const isNeonDb = process.env.DATABASE_URL?.includes('neon.tech');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20, // Increased for concurrent requests
  min: 2, // Keep some connections alive
  idleTimeoutMillis: 60000, // 60 seconds - longer to reduce reconnection overhead
  connectionTimeoutMillis: 45000, // 45 seconds for Neon cold starts
  allowExitOnIdle: false, // Keep pool alive
  ssl: isNeonDb
    ? { rejectUnauthorized: false }
    : undefined,
  // TCP keepalive surfaces dead connections (silently dropped by cloud LBs /
  // Neon idle reaper) within seconds. Without this, a query on a stale socket
  // hangs for minutes — long enough to freeze a realtime voice turn while
  // waiting on `await` and never sending a tool result back to OpenAI.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  // Tighter statement timeout so a stalled query can't outlive a voice turn.
  // Realtime tool calls have their own ~6s ceiling in apps/api/src/ws/realtime.ts;
  // this is a backstop for non-realtime paths.
  statement_timeout: 10000,
  // Cap how long a single query/connection may wait. If the socket is dead the
  // client emits an error instead of hanging the awaiting caller forever.
  query_timeout: 10000,
});

export { pool };

pool.on('error', (err) => {
  logger.error('Unexpected database pool error', err);
});

pool.on('connect', () => {
  logger.info('New database connection established');
});

// Create Drizzle client
export const db = drizzle(pool, { schema });

// Export schema for use in queries
export * from './schema';

// Utility to test connection
export async function testConnection(): Promise<boolean> {
  try {
    const client = await pool.connect();
    await client.query('SELECT NOW()');
    client.release();
    logger.info('Database connection successful');
    return true;
  } catch (error) {
    logger.error('Database connection failed', error);
    return false;
  }
}

// Graceful shutdown
export async function closeDatabase(): Promise<void> {
  await pool.end();
  logger.info('Database connection closed');
}
