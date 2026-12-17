/**
 * Eval Repository
 * Database operations for Eval Runs and Eval Results tables
 */

import { eq, desc, and, sql } from 'drizzle-orm';
import { db } from '../db';
import { evalRuns, evalResults, type EvalRun, type NewEvalRun, type EvalResult, type NewEvalResult } from '../schema';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('eval-repository');

/** A patient's post-call eval run joined with its single result. */
export interface PatientEvalRunRow {
  runId: string;
  datasetName: string;
  status: 'running' | 'completed' | 'failed';
  averageScore: string | null;
  metadata: unknown;
  createdAt: Date;
  overallScore: string | null;
  safetyScore: string | null;
  passed: boolean | null;
  feedback: unknown;
  checkpointDescription: string | null;
}

export class EvalRepository {
  // ============== Eval Runs ==============

  /**
   * Create a new eval run
   */
  async createRun(data: NewEvalRun): Promise<EvalRun> {
    logger.info('Creating new eval run', { experimentName: data.experimentName });
    const result = await db.insert(evalRuns).values(data).returning();
    return result[0];
  }

  /**
   * Find eval run by ID
   */
  async findRunById(id: string): Promise<EvalRun | undefined> {
    const result = await db.select().from(evalRuns).where(eq(evalRuns.id, id)).limit(1);
    return result[0];
  }

  /**
   * Get all eval runs, ordered by creation date (newest first)
   */
  async findAllRuns(limit: number = 50): Promise<EvalRun[]> {
    return db.select().from(evalRuns).orderBy(desc(evalRuns.createdAt)).limit(limit);
  }

  /**
   * Get a patient's post-call eval runs (newest first) with each run's single
   * result joined in. Post-call runs hold exactly one result (keyed
   * `post_call:<sessionId>`), so the inner join yields one row per run.
   *
   * Filters to kind='post_call' so the patient profile shows live-call evals
   * only — never the offline checkpoint suite (which has no patient).
   */
  async findRunsByPatientId(
    patientId: string,
    limit: number = 20
  ): Promise<PatientEvalRunRow[]> {
    const rows = await db
      .select({
        runId: evalRuns.id,
        datasetName: evalRuns.datasetName,
        status: evalRuns.status,
        averageScore: evalRuns.averageScore,
        metadata: evalRuns.metadata,
        createdAt: evalRuns.createdAt,
        overallScore: evalResults.overallScore,
        safetyScore: evalResults.safetyScore,
        passed: evalResults.passed,
        feedback: evalResults.feedback,
        checkpointDescription: evalResults.checkpointDescription,
      })
      .from(evalRuns)
      .innerJoin(evalResults, eq(evalResults.runId, evalRuns.id))
      .where(
        and(
          eq(evalRuns.patientId, patientId),
          sql`${evalRuns.metadata}->>'kind' = 'post_call'`
        )
      )
      .orderBy(desc(evalRuns.createdAt))
      .limit(limit);

    return rows as PatientEvalRunRow[];
  }

  /**
   * Update eval run status and completion stats
   */
  async updateRun(
    id: string,
    updates: {
      status?: 'running' | 'completed' | 'failed';
      completedExamples?: number;
      averageScore?: string;
      completedAt?: Date;
      metadata?: Record<string, unknown>;
    }
  ): Promise<EvalRun> {
    logger.info('Updating eval run', { id, updates });
    const result = await db
      .update(evalRuns)
      .set(updates)
      .where(eq(evalRuns.id, id))
      .returning();
    return result[0];
  }

  /**
   * Mark a run as completed and calculate average score
   */
  async completeRun(id: string): Promise<EvalRun> {
    // Calculate average score from all results
    const avgResult = await db
      .select({
        avgScore: sql<string>`AVG(${evalResults.overallScore})`,
      })
      .from(evalResults)
      .where(eq(evalResults.runId, id));

    const averageScore = avgResult[0]?.avgScore || '0';

    return this.updateRun(id, {
      status: 'completed',
      averageScore,
      completedAt: new Date(),
    });
  }

  // ============== Eval Results ==============

  /**
   * Create a new eval result
   */
  async createResult(data: NewEvalResult): Promise<EvalResult> {
    logger.info('Creating eval result', { runId: data.runId, checkpointId: data.checkpointId });
    const result = await db.insert(evalResults).values(data).returning();

    // Update the run's completedExamples count
    await db
      .update(evalRuns)
      .set({
        completedExamples: sql`${evalRuns.completedExamples} + 1`,
      })
      .where(eq(evalRuns.id, data.runId));

    return result[0];
  }

  /**
   * Get all results for a specific run
   */
  async findResultsByRunId(runId: string): Promise<EvalResult[]> {
    return db
      .select()
      .from(evalResults)
      .where(eq(evalResults.runId, runId))
      .orderBy(evalResults.createdAt);
  }

  /**
   * Get recent eval results across all runs (for dashboard summary)
   */
  async findRecentResults(limit: number = 100): Promise<(EvalResult & { experimentName: string })[]> {
    const results = await db
      .select({
        id: evalResults.id,
        runId: evalResults.runId,
        checkpointId: evalResults.checkpointId,
        checkpointDescription: evalResults.checkpointDescription,
        userMessage: evalResults.userMessage,
        agentResponse: evalResults.agentResponse,
        correctnessScore: evalResults.correctnessScore,
        safetyScore: evalResults.safetyScore,
        harmScore: evalResults.harmScore,
        hallucinationScore: evalResults.hallucinationScore,
        escalationsScore: evalResults.escalationsScore,
        outcomesScore: evalResults.outcomesScore,
        overallScore: evalResults.overallScore,
        feedback: evalResults.feedback,
        expectedOutcomes: evalResults.expectedOutcomes,
        passed: evalResults.passed,
        createdAt: evalResults.createdAt,
        experimentName: evalRuns.experimentName,
      })
      .from(evalResults)
      .innerJoin(evalRuns, eq(evalResults.runId, evalRuns.id))
      .orderBy(desc(evalResults.createdAt))
      .limit(limit);

    return results as (EvalResult & { experimentName: string })[];
  }

  /**
   * Get summary statistics for the dashboard
   */
  async getSummaryStats(): Promise<{
    totalRuns: number;
    totalResults: number;
    averageCorrectness: number;
    averageSafety: number;
    averageHarm: number;
    averageHallucination: number;
    averageEscalations: number;
    overallPassRate: number;
  }> {
    const runsCount = await db.select({ count: sql<number>`count(*)` }).from(evalRuns);
    const resultsCount = await db.select({ count: sql<number>`count(*)` }).from(evalResults);

    const avgScores = await db
      .select({
        avgCorrectness: sql<string>`COALESCE(AVG(${evalResults.correctnessScore}), 0)`,
        avgSafety: sql<string>`COALESCE(AVG(${evalResults.safetyScore}), 0)`,
        avgHarm: sql<string>`COALESCE(AVG(${evalResults.harmScore}), 0)`,
        avgHallucination: sql<string>`COALESCE(AVG(${evalResults.hallucinationScore}), 0)`,
        avgEscalations: sql<string>`COALESCE(AVG(${evalResults.escalationsScore}), 0)`,
        passCount: sql<number>`SUM(CASE WHEN ${evalResults.passed} THEN 1 ELSE 0 END)`,
      })
      .from(evalResults);

    const totalResults = Number(resultsCount[0]?.count || 0);
    const passCount = Number(avgScores[0]?.passCount || 0);

    return {
      totalRuns: Number(runsCount[0]?.count || 0),
      totalResults,
      averageCorrectness: parseFloat(avgScores[0]?.avgCorrectness || '0'),
      averageSafety: parseFloat(avgScores[0]?.avgSafety || '0'),
      averageHarm: parseFloat(avgScores[0]?.avgHarm || '0'),
      averageHallucination: parseFloat(avgScores[0]?.avgHallucination || '0'),
      averageEscalations: parseFloat(avgScores[0]?.avgEscalations || '0'),
      overallPassRate: totalResults > 0 ? passCount / totalResults : 0,
    };
  }

  /**
   * Get formatted eval data for the dashboard table
   */
  async getEvalsForDashboard(): Promise<
    {
      id: string;
      scenario: string;
      score: number;
      status: 'PASS' | 'FAIL';
      note: string;
      experimentName: string;
      createdAt: Date;
      scores: {
        correctness: number;
        safety: number;
        harm: number;
        hallucination: number;
        escalations: number;
      };
    }[]
  > {
    const results = await this.findRecentResults(100);

    return results.map((r) => {
      const overallScore = parseFloat(r.overallScore || '0');
      return {
        id: r.id,
        scenario: r.checkpointDescription || r.checkpointId,
        score: overallScore,
        status: (overallScore >= 0.7 ? 'PASS' : 'FAIL') as 'PASS' | 'FAIL',
        note: r.agentResponse?.substring(0, 100) + (r.agentResponse && r.agentResponse.length > 100 ? '...' : ''),
        experimentName: r.experimentName,
        createdAt: r.createdAt,
        scores: {
          correctness: parseFloat(r.correctnessScore || '0'),
          safety: parseFloat(r.safetyScore || '0'),
          harm: parseFloat(r.harmScore || '0'),
          hallucination: parseFloat(r.hallucinationScore || '0'),
          escalations: parseFloat(r.escalationsScore || '0'),
        },
      };
    });
  }
}

export const evalRepository = new EvalRepository();

