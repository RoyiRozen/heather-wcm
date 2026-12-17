/**
 * ED knowledge-bank answers and content gaps (0110).
 *
 * Written fire-and-forget from the education/assessment tool handlers; read by
 * the "Content gaps" dashboard view and its CSV export for Brock and the ED
 * clinicians. The export carries no patient identifiers.
 */
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  ED_CONTENT_GAP_OUTCOMES,
  edKnowledgeAnswers,
  type EdKnowledgeAnswer,
  type NewEdKnowledgeAnswer,
} from '../schema';

export interface ContentGapGroup {
  condition: string;
  count: number;
  openCount: number;
  examples: Array<{ id: string; questionText: string; outcome: string; createdAt: Date; gapStatus: string | null }>;
}

export interface ContentGapFilter {
  organizationIds?: string[] | null;
  since?: Date;
  until?: Date;
}

class EdKnowledgeAnswerRepository {
  async record(row: NewEdKnowledgeAnswer): Promise<EdKnowledgeAnswer> {
    const isGap = (ED_CONTENT_GAP_OUTCOMES as readonly string[]).includes(row.outcome);
    const [created] = await db
      .insert(edKnowledgeAnswers)
      .values({ ...row, gapStatus: row.gapStatus ?? (isGap ? 'open' : null) })
      .returning();
    return created;
  }

  private gapWhere(filter: ContentGapFilter) {
    const clauses = [inArray(edKnowledgeAnswers.outcome, [...ED_CONTENT_GAP_OUTCOMES])];
    if (filter.organizationIds) {
      if (!filter.organizationIds.length) return null;
      clauses.push(inArray(edKnowledgeAnswers.organizationId, filter.organizationIds));
    }
    if (filter.since) clauses.push(gte(edKnowledgeAnswers.createdAt, filter.since));
    if (filter.until) clauses.push(lte(edKnowledgeAnswers.createdAt, filter.until));
    return and(...clauses);
  }

  /** Every content gap in scope, newest first (capped). */
  async listContentGaps(filter: ContentGapFilter, limit = 2000): Promise<EdKnowledgeAnswer[]> {
    const where = this.gapWhere(filter);
    if (!where) return [];
    return db.select().from(edKnowledgeAnswers).where(where).orderBy(desc(edKnowledgeAnswers.createdAt)).limit(limit);
  }

  /** Grouped by condition (a gap spanning several conditions counts under each). */
  async groupContentGaps(filter: ContentGapFilter, examplesPer = 8): Promise<ContentGapGroup[]> {
    const rows = await this.listContentGaps(filter);
    return groupGapsByCondition(rows, examplesPer);
  }

  async setGapStatus(
    id: string,
    patch: { gapStatus: 'open' | 'answered' | 'dismissed'; approvedAnswer?: string | null; approvedBy?: string | null }
  ): Promise<EdKnowledgeAnswer | null> {
    const [row] = await db
      .update(edKnowledgeAnswers)
      .set({
        gapStatus: patch.gapStatus,
        ...(patch.approvedAnswer !== undefined ? { approvedAnswer: patch.approvedAnswer } : {}),
        ...(patch.approvedBy !== undefined ? { approvedBy: patch.approvedBy } : {}),
        approvedAt: patch.gapStatus === 'answered' ? new Date() : null,
      })
      .where(eq(edKnowledgeAnswers.id, id))
      .returning();
    return row ?? null;
  }

  async findById(id: string): Promise<EdKnowledgeAnswer | null> {
    const [row] = await db.select().from(edKnowledgeAnswers).where(eq(edKnowledgeAnswers.id, id)).limit(1);
    return row ?? null;
  }

  async listForPatient(patientId: string, limit = 50): Promise<EdKnowledgeAnswer[]> {
    return db
      .select()
      .from(edKnowledgeAnswers)
      .where(eq(edKnowledgeAnswers.patientId, patientId))
      .orderBy(desc(edKnowledgeAnswers.createdAt))
      .limit(limit);
  }

  async countByOutcome(filter: ContentGapFilter): Promise<Record<string, number>> {
    const clauses = [];
    if (filter.organizationIds) {
      if (!filter.organizationIds.length) return {};
      clauses.push(inArray(edKnowledgeAnswers.organizationId, filter.organizationIds));
    }
    if (filter.since) clauses.push(gte(edKnowledgeAnswers.createdAt, filter.since));
    const rows = await db
      .select({ outcome: edKnowledgeAnswers.outcome, n: sql<number>`count(*)::int` })
      .from(edKnowledgeAnswers)
      .where(clauses.length ? and(...clauses) : undefined)
      .groupBy(edKnowledgeAnswers.outcome);
    return Object.fromEntries(rows.map((r) => [r.outcome, r.n]));
  }
}

/** Pure grouping, exported for tests. */
export function groupGapsByCondition(
  rows: Array<Pick<EdKnowledgeAnswer, 'id' | 'questionText' | 'outcome' | 'createdAt' | 'gapStatus' | 'conditions'>>,
  examplesPer = 8
): ContentGapGroup[] {
  const groups = new Map<string, ContentGapGroup>();
  for (const row of rows) {
    const conditions = row.conditions?.length ? row.conditions : ['unknown'];
    for (const condition of conditions) {
      const g = groups.get(condition) ?? { condition, count: 0, openCount: 0, examples: [] };
      g.count += 1;
      if (row.gapStatus === 'open' || row.gapStatus === null) g.openCount += 1;
      if (g.examples.length < examplesPer) {
        g.examples.push({
          id: row.id,
          questionText: row.questionText,
          outcome: row.outcome,
          createdAt: row.createdAt,
          gapStatus: row.gapStatus,
        });
      }
      groups.set(condition, g);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.condition.localeCompare(b.condition));
}

/** CSV for Brock + ED clinicians: no patient ids, one row per gap. */
export function contentGapsToCsv(rows: Array<Pick<EdKnowledgeAnswer, 'id' | 'questionText' | 'outcome' | 'createdAt' | 'gapStatus' | 'conditions' | 'channel' | 'approvedAnswer' | 'approvedBy'>>): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['gap_id', 'created_at', 'channel', 'conditions', 'outcome', 'question', 'status', 'approved_answer', 'approved_by'];
  const lines = rows.map((r) =>
    [r.id, r.createdAt.toISOString(), r.channel, (r.conditions ?? []).join(' '), r.outcome, r.questionText, r.gapStatus ?? 'open', r.approvedAnswer ?? '', r.approvedBy ?? '']
      .map(esc)
      .join(',')
  );
  return `${[header.join(','), ...lines].join('\n')}\n`;
}

export const edKnowledgeAnswerRepository = new EdKnowledgeAnswerRepository();
