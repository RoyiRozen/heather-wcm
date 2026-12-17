/**
 * Drizzle Kit Configuration
 * Used for generating and running migrations
 */

import type { Config } from 'drizzle-kit';
import 'dotenv/config';

export default {
  schema: './packages/storage/src/schema.ts',
  out: './packages/storage/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL || 'postgresql://localhost:5432/hf_companion',
  },
} satisfies Config;

