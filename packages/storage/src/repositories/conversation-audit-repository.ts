import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  sql,
} from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  conversationAuditFindings,
  conversationAuditRuns,
  conversationTriageDecisions,
  db,
  transcripts,
  type ConversationAuditFinding,
  type ConversationAuditRun,
  type ConversationTriageDecision,
  type NewConversationAuditFinding,
  type NewConversationAuditRun,
  type NewConversationTriageDecision,
  type Transcript,
} from '../db';

const logger = createLogger('conversation-audit-repository');

export type ConversationAuditFindingStatus =
  | 'open'
  | 'valid'
  | 'dismissed'
  | 'converted_to_escalation'
  | 'follow_up_created';

export type ConversationAuditDismissReason =
  | 'incorrect_evidence'
  | 'patient_baseline_explains_it'
  | 'already_handled'
  | 'not_clinically_significant'
  | 'duplicate'
  | 'policy_mismatch'
  | 'other';

export class ConversationAuditRepository {
  async enqueueRun(data: NewConversationAuditRun): Promise<ConversationAuditRun> {
    logger.info('Enqueueing conversation audit run', {
      transcriptId: data.transcriptId,
      conversationId: data.conversationId,
      channel: data.channel,
    });

    const inserted = await db
      .insert(conversationAuditRuns)
      .values(data)
      .onConflictDoNothing({ target: conversationAuditRuns.transcriptId })
      .returning();

    if (inserted[0]) {
      return inserted[0];
    }

    const existing = await this.findRunByTranscriptId(data.transcriptId);
    if (!existing) {
      throw new Error(`Conversation audit run conflict but no row found: ${data.transcriptId}`);
    }
    return existing;
  }

  async findRunById(id: string): Promise<ConversationAuditRun | undefined> {
    const result = await db
      .select()
      .from(conversationAuditRuns)
      .where(eq(conversationAuditRuns.id, id))
      .limit(1);
    return result[0];
  }

  async findRunByTranscriptId(transcriptId: string): Promise<ConversationAuditRun | undefined> {
    const result = await db
      .select()
      .from(conversationAuditRuns)
      .where(eq(conversationAuditRuns.transcriptId, transcriptId))
      .limit(1);
    return result[0];
  }

  async findDueQueued(limit = 10, now = new Date()): Promise<ConversationAuditRun[]> {
    return db
      .select()
      .from(conversationAuditRuns)
      .where(and(eq(conversationAuditRuns.status, 'queued'), lte(conversationAuditRuns.eligibleAt, now)))
      .orderBy(asc(conversationAuditRuns.eligibleAt))
      .limit(limit);
  }

  async markRunRunning(id: string): Promise<ConversationAuditRun | undefined> {
    const result = await db
      .update(conversationAuditRuns)
      .set({
        status: 'running',
        startedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: null,
        errorDetails: null,
      })
      .where(eq(conversationAuditRuns.id, id))
      .returning();
    return result[0];
  }

  async completeRun(
    id: string,
    updates: Pick<NewConversationAuditRun, 'inputSummary' | 'resultSummary' | 'model' | 'configVersion'>
  ): Promise<ConversationAuditRun | undefined> {
    const result = await db
      .update(conversationAuditRuns)
      .set({
        ...updates,
        status: 'completed',
        completedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: null,
        errorDetails: null,
      })
      .where(eq(conversationAuditRuns.id, id))
      .returning();
    return result[0];
  }

  async failRun(
    id: string,
    errorMessage: string,
    errorDetails?: unknown
  ): Promise<ConversationAuditRun | undefined> {
    const result = await db
      .update(conversationAuditRuns)
      .set({
        status: 'failed',
        errorMessage,
        errorDetails,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(conversationAuditRuns.id, id))
      .returning();
    return result[0];
  }

  async listRuns(options: {
    limit?: number;
    offset?: number;
    status?: 'queued' | 'running' | 'completed' | 'failed';
  } = {}): Promise<ConversationAuditRun[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const query = db.select().from(conversationAuditRuns);
    const filtered = options.status
      ? query.where(eq(conversationAuditRuns.status, options.status))
      : query;

    return filtered.orderBy(desc(conversationAuditRuns.createdAt)).limit(limit).offset(offset);
  }

  async upsertFindings(
    findings: NewConversationAuditFinding[]
  ): Promise<ConversationAuditFinding[]> {
    if (findings.length === 0) {
      return [];
    }

    return db
      .insert(conversationAuditFindings)
      .values(findings)
      .onConflictDoUpdate({
        target: [
          conversationAuditFindings.conversationId,
          conversationAuditFindings.findingType,
          conversationAuditFindings.zone,
        ],
        set: {
          runId: sql`excluded.run_id`,
          transcriptId: sql`excluded.transcript_id`,
          patientId: sql`excluded.patient_id`,
          confidence: sql`excluded.confidence`,
          summary: sql`excluded.summary`,
          observedBehavior: sql`excluded.observed_behavior`,
          expectedBehavior: sql`excluded.expected_behavior`,
          recommendedAction: sql`excluded.recommended_action`,
          transcriptEvidence: sql`excluded.transcript_evidence`,
          policyCitations: sql`excluded.policy_citations`,
          relatedToolRefs: sql`excluded.related_tool_refs`,
          relatedEscalationIds: sql`excluded.related_escalation_ids`,
          suggestedPromptType: sql`excluded.suggested_prompt_type`,
          suggestedLevel: sql`excluded.suggested_level`,
          highPriority: sql`excluded.high_priority`,
          updatedAt: new Date(),
        },
      })
      .returning();
  }

  async findFindingsByRunId(runId: string): Promise<ConversationAuditFinding[]> {
    return db
      .select()
      .from(conversationAuditFindings)
      .where(eq(conversationAuditFindings.runId, runId))
      .orderBy(desc(conversationAuditFindings.highPriority), desc(conversationAuditFindings.createdAt));
  }

  async findFindingsByRunIds(runIds: string[]): Promise<ConversationAuditFinding[]> {
    if (runIds.length === 0) return [];
    return db
      .select()
      .from(conversationAuditFindings)
      .where(inArray(conversationAuditFindings.runId, runIds))
      .orderBy(desc(conversationAuditFindings.highPriority), desc(conversationAuditFindings.createdAt));
  }

  async findFindingById(id: string): Promise<ConversationAuditFinding | undefined> {
    const result = await db
      .select()
      .from(conversationAuditFindings)
      .where(eq(conversationAuditFindings.id, id))
      .limit(1);
    return result[0];
  }

  async updateFindingReview(
    id: string,
    updates: {
      reviewStatus: ConversationAuditFindingStatus;
      reviewedByUserId?: string | null;
      reviewerNotes?: string | null;
      dismissalReason?: ConversationAuditDismissReason | null;
      convertedEscalationId?: string | null;
      followUpPendingItemId?: string | null;
    }
  ): Promise<ConversationAuditFinding | undefined> {
    const result = await db
      .update(conversationAuditFindings)
      .set({
        ...updates,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(conversationAuditFindings.id, id))
      .returning();
    return result[0];
  }

  async createTriageDecision(
    data: NewConversationTriageDecision
  ): Promise<ConversationTriageDecision> {
    const result = await db.insert(conversationTriageDecisions).values(data).returning();
    return result[0];
  }

  async findTriageDecisionsByTranscriptId(
    transcriptId: string
  ): Promise<ConversationTriageDecision[]> {
    return db
      .select()
      .from(conversationTriageDecisions)
      .where(eq(conversationTriageDecisions.transcriptId, transcriptId))
      .orderBy(asc(conversationTriageDecisions.createdAt));
  }

  /**
   * Quiet SMS threads with no audit run yet AND at least one patient message
   * (LLM cost plan 1.3, W3). The patient-message test lives in SQL on purpose:
   * filtered in JS, outbound-only threads would stay "unaudited" forever and
   * fill this oldest-first page every minute, starving real threads. A thread
   * that later gets a reply is picked up then (the reply bumps updated_at).
   */
  buildUnauditedInactiveSmsTranscriptsQuery(cutoff: Date, limit = 25) {
    return db
      .select({ transcript: transcripts })
      .from(transcripts)
      .leftJoin(conversationAuditRuns, eq(conversationAuditRuns.transcriptId, transcripts.id))
      .where(
        and(
          eq(transcripts.channel, 'sms'),
          lte(transcripts.updatedAt, cutoff),
          isNull(conversationAuditRuns.id),
          sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${transcripts.messages}) = 'array' THEN ${transcripts.messages} ELSE '[]'::jsonb END
            ) AS m WHERE m->>'role' = 'user'
          )`
        )
      )
      .orderBy(asc(transcripts.updatedAt))
      .limit(limit);
  }

  async findUnauditedInactiveSmsTranscripts(cutoff: Date, limit = 25): Promise<Transcript[]> {
    const rows = await this.buildUnauditedInactiveSmsTranscriptsQuery(cutoff, limit);
    return rows.map((row) => row.transcript);
  }
}

export const conversationAuditRepository = new ConversationAuditRepository();
