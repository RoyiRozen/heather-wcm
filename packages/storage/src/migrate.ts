/**
 * Database migration script
 * Run with: npm run db:migrate
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('migrate');

type DriftRepair = {
  label: string;
  sqlFile: string;
  isMissing: (pool: Pool) => Promise<boolean>;
};

const driftRepairs: DriftRepair[] = [
  {
    label: '0015_user_professional_role',
    sqlFile: '../migrations/0015_user_professional_role.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'users'
            AND column_name = 'professional_role'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
  {
    label: '0024_user_terms_consent',
    sqlFile: '../migrations/0024_user_terms_consent.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'users'
            AND column_name = 'terms_accepted'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
  {
    label: '0025_add_technical_team_role',
    sqlFile: '../migrations/0025_add_technical_team_role.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public'
            AND t.typname = 'professional_role'
            AND e.enumlabel = 'technical_team'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
  {
    // Migration 0026 (which extends pending_item_type with reschedule/call_pcp/
    // call_labs/assign_protocol) was never added to meta/_journal.json, so
    // drizzle's migrate() never applied it on production. The trial-patient
    // reseed seeds a 'call_pcp' pending item for the decompensation stage and
    // crashed with `invalid input value for enum pending_item_type: "call_pcp"`,
    // which reverted demographic edits and failed the trial reset on every
    // interaction with a demo patient. ALTER TYPE ... ADD VALUE cannot run inside
    // a transaction (drizzle wraps journal migrations in one), so we apply it
    // here via the non-transactional pool, matching the 0025 enum repair.
    label: '0026_symptom_followup_pending_item_types',
    sqlFile: '../migrations/0026_symptom_followup_escalation.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public'
            AND t.typname = 'pending_item_type'
            AND e.enumlabel = 'call_pcp'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
  {
    label: '0038_pilot',
    sqlFile: '../migrations/0038_pilot.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'patients'
            AND column_name = 'payer'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
  {
    label: '0042_patient_care_stage',
    sqlFile: '../migrations/0042_patient_care_stage.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'patients'
            AND column_name = 'care_stage'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
  {
    label: '0043_eval_run_patient_id',
    sqlFile: '../migrations/0043_eval_run_patient_id.sql',
    async isMissing(pool) {
      const result = await pool.query<{ exists: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'eval_runs'
            AND column_name = 'patient_id'
        ) AS "exists"
      `);

      return !result.rows[0]?.exists;
    },
  },
];

async function repairSkippedMigrations(pool: Pool) {
  for (const repair of driftRepairs) {
    if (!(await repair.isMissing(pool))) {
      continue;
    }

    const sqlPath = path.resolve(__dirname, repair.sqlFile);
    logger.warn(`Detected drift for ${repair.label}; applying repair SQL directly`, {
      path: sqlPath,
    });

    const ddl = fs.readFileSync(sqlPath, 'utf8');
    await pool.query(ddl);

    if (await repair.isMissing(pool)) {
      throw new Error(`Repair for ${repair.label} did not converge`);
    }

    logger.info(`Repair completed for ${repair.label}`);
  }
}

async function runMigrations() {
  if (!process.env.DATABASE_URL) {
    logger.error('DATABASE_URL environment variable is not set!');
    logger.error('Cannot run migrations without a database connection.');
    process.exit(1);
  }

  logger.info('Starting database migrations...');
  logger.info('Database URL', { url: process.env.DATABASE_URL.replace(/:[^:@]+@/, ':****@') });

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 10000,
  });

  const db = drizzle(pool);

  try {
    await pool.query('SELECT 1');
    logger.info('Database connection successful');

    const migrationsPath = path.resolve(__dirname, '../migrations');
    logger.info('Migrations path', { path: migrationsPath });

    await migrate(db, { migrationsFolder: migrationsPath });
    await repairSkippedMigrations(pool);
    logger.info('Migrations completed successfully');
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('Migration failed', {
      error: errorMessage,
      stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  } finally {
    await pool.end();
  }
}

runMigrations();
