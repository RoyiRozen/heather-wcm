/**
 * Weight Log Repository
 * Database operations for WeightLog table
 */

import { eq, desc, and, gte, sql } from 'drizzle-orm';
import { db, weightLogs, type WeightLog, type NewWeightLog } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('weight-log-repository');

export class WeightLogRepository {
  /**
   * Create a new weight log entry
   */
  async create(data: NewWeightLog): Promise<WeightLog> {
    logger.info('Creating weight log', { patientId: data.patientId, weight: data.weightLbs });
    const result = await db.insert(weightLogs).values(data).returning();
    return result[0];
  }

  /**
   * Get all weight logs for a patient
   */
  async findByPatientId(patientId: string, limit?: number): Promise<WeightLog[]> {
    const query = db
      .select()
      .from(weightLogs)
      .where(eq(weightLogs.patientId, patientId))
      .orderBy(desc(weightLogs.loggedAt));

    if (limit) {
      return query.limit(limit);
    }

    return query;
  }

  /**
   * Get weight logs for a patient within a date range
   */
  async findByPatientIdAndDateRange(
    patientId: string,
    startDate: Date,
    endDate?: Date
  ): Promise<WeightLog[]> {
    const conditions = [eq(weightLogs.patientId, patientId), gte(weightLogs.loggedAt, startDate)];

    if (endDate) {
      conditions.push(sql`${weightLogs.loggedAt} <= ${endDate}`);
    }

    return db
      .select()
      .from(weightLogs)
      .where(and(...conditions))
      .orderBy(desc(weightLogs.loggedAt));
  }

  /**
   * Get the most recent weight log for a patient
   */
  async findLatestByPatientId(
    patientId: string,
    options: { asOf?: Date } = {}
  ): Promise<WeightLog | undefined> {
    const conditions = [eq(weightLogs.patientId, patientId)];

    if (options.asOf) {
      conditions.push(sql`${weightLogs.loggedAt} <= ${options.asOf}`);
    }

    const result = await db
      .select()
      .from(weightLogs)
      .where(and(...conditions))
      .orderBy(desc(weightLogs.loggedAt))
      .limit(1);

    return result[0];
  }

  /**
   * Get weight logs that triggered alerts
   */
  async findAlertsForPatient(patientId: string, limit: number = 10): Promise<WeightLog[]> {
    return db
      .select()
      .from(weightLogs)
      .where(and(eq(weightLogs.patientId, patientId), eq(weightLogs.alertTriggered, true)))
      .orderBy(desc(weightLogs.loggedAt))
      .limit(limit);
  }

  /**
   * Calculate weight trend for a patient
   */
  async calculateTrend(
    patientId: string,
    days: number = 7
  ): Promise<'increasing' | 'stable' | 'decreasing'> {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const logs = await this.findByPatientIdAndDateRange(patientId, startDate);

    if (logs.length < 2) {
      return 'stable';
    }

    // Calculate average change
    let totalChange = 0;
    for (let i = 0; i < logs.length - 1; i++) {
      const current = parseFloat(logs[i].weightLbs as string);
      const previous = parseFloat(logs[i + 1].weightLbs as string);
      totalChange += current - previous;
    }

    const avgChange = totalChange / (logs.length - 1);

    if (avgChange > 0.5) return 'increasing';
    if (avgChange < -0.5) return 'decreasing';
    return 'stable';
  }

  /**
   * Analyze weight gain over a rolling period (e.g., 7 days)
   * Returns a policy-neutral rolling delta. Clinical duration/severity rules
   * belong in triage, not in this generic storage helper.
   */
  async analyzeWeightGainOverPeriod(
    patientId: string,
    days: number = 7
  ): Promise<{
    hasData: boolean;
    oldestWeight: number | null;
    latestWeight: number | null;
    totalGain: number | null;
    periodDays: number;
    logs: WeightLog[];
  }> {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const logs = await this.findByPatientIdAndDateRange(patientId, startDate);

    if (logs.length < 2) {
      return {
        hasData: false,
        oldestWeight: null,
        latestWeight: null,
        totalGain: null,
        periodDays: days,
        logs: [],
      };
    }

    // logs are sorted DESC (newest first), so:
    // logs[0] = latest, logs[logs.length - 1] = oldest in range
    const latestWeight = parseFloat(logs[0].weightLbs as string);
    const oldestWeight = parseFloat(logs[logs.length - 1].weightLbs as string);
    const totalGain = latestWeight - oldestWeight;

    return {
      hasData: true,
      oldestWeight,
      latestWeight,
      totalGain,
      periodDays: days,
      logs,
    };
  }

  /**
   * Update a weight log entry
   */
  async update(id: string, data: Partial<NewWeightLog>): Promise<WeightLog> {
    const result = await db
      .update(weightLogs)
      .set(data)
      .where(eq(weightLogs.id, id))
      .returning();

    return result[0];
  }

  /**
   * Delete a weight log entry
   */
  async delete(id: string): Promise<void> {
    await db.delete(weightLogs).where(eq(weightLogs.id, id));
  }
}

export const weightLogRepository = new WeightLogRepository();
