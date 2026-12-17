/**
 * Clinical Studio repositories (CS1): scenarios, rubric versions, labels.
 *
 * Rules encoded here rather than trusted to callers:
 *  - Rubric rows are append-only: there is no update method; a rubric change is
 *    a new version row. `activateRubricVersion` is the only writer of `active`
 *    and keeps exactly one version active (transactional swap).
 *  - Scenario and golden-label imports upsert on their stable keys (card_id /
 *    source_key) so the seeder is idempotent by construction.
 */
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { db } from '../db';
import {
  clinicalLabels,
  clinicalReviewCalls,
  clinicalStudioSessions,
  evalRubricVersions,
  evalScenarios,
  type ClinicalLabel,
  type ClinicalLabelSplit,
  type ClinicalReviewCall,
  type ClinicalStudioSession,
  type EvalRubricVersion,
  type EvalScenario,
  type NewClinicalLabel,
  type NewClinicalReviewCall,
  type NewClinicalStudioSession,
  type NewEvalScenario,
  type RubricDimension,
} from '../schema';
import type { ScenarioCard } from '../lib/clinical-studio-import';

class ClinicalStudioRepository {
  // ---------------------------------------------------------------- scenarios

  async upsertScenarioByCardId(card: ScenarioCard): Promise<{ id: string; created: boolean }> {
    const existing = await db
      .select({ id: evalScenarios.id })
      .from(evalScenarios)
      .where(eq(evalScenarios.cardId, card.cardId))
      .limit(1);
    const values = {
      cardId: card.cardId,
      profileId: card.profileId,
      name: card.name,
      focus: card.focus,
      why: card.why,
      hiddenTruths: card.hiddenTruths,
      expectedBehaviors: card.expectedBehaviors,
      draftTier: card.draftTier,
      status: card.status,
      version: card.version,
    };
    const [row] = await db
      .insert(evalScenarios)
      .values(values)
      .onConflictDoUpdate({
        target: evalScenarios.cardId,
        set: { ...values, updatedAt: new Date() },
      })
      .returning({ id: evalScenarios.id });
    return { id: row.id, created: existing.length === 0 };
  }

  async findScenarioIdByCardId(cardId: string): Promise<string | null> {
    const [row] = await db
      .select({ id: evalScenarios.id })
      .from(evalScenarios)
      .where(eq(evalScenarios.cardId, cardId))
      .limit(1);
    return row?.id ?? null;
  }

  async getScenario(id: string): Promise<EvalScenario | null> {
    const [row] = await db.select().from(evalScenarios).where(eq(evalScenarios.id, id)).limit(1);
    return row ?? null;
  }

  async listActiveScenarios(): Promise<EvalScenario[]> {
    return db
      .select()
      .from(evalScenarios)
      .where(eq(evalScenarios.status, 'active'))
      .orderBy(evalScenarios.cardId);
  }

  // ------------------------------------------------------------------- rubric

  async findRubricVersion(version: number): Promise<EvalRubricVersion | null> {
    const [row] = await db
      .select()
      .from(evalRubricVersions)
      .where(eq(evalRubricVersions.version, version))
      .limit(1);
    return row ?? null;
  }

  /** Append-only: throws if the version already exists rather than mutating it. */
  async insertRubricVersion(version: number, dimensions: RubricDimension[]): Promise<void> {
    if (await this.findRubricVersion(version)) {
      throw new Error(`eval_rubric version ${version} already exists — rubric rows never mutate`);
    }
    await db.insert(evalRubricVersions).values({ version, dimensions, active: false });
  }

  async hasActiveRubric(): Promise<boolean> {
    const [row] = await db
      .select({ id: evalRubricVersions.id })
      .from(evalRubricVersions)
      .where(eq(evalRubricVersions.active, true))
      .limit(1);
    return Boolean(row);
  }

  async getActiveRubric(): Promise<EvalRubricVersion | null> {
    const [row] = await db
      .select()
      .from(evalRubricVersions)
      .where(eq(evalRubricVersions.active, true))
      .orderBy(desc(evalRubricVersions.version))
      .limit(1);
    return row ?? null;
  }

  /** The only writer of `active`. Keeps exactly one version active. */
  async activateRubricVersion(version: number): Promise<void> {
    await db.transaction(async (tx) => {
      const [target] = await tx
        .select({ id: evalRubricVersions.id })
        .from(evalRubricVersions)
        .where(eq(evalRubricVersions.version, version))
        .limit(1);
      if (!target) {
        throw new Error(`eval_rubric version ${version} does not exist`);
      }
      await tx
        .update(evalRubricVersions)
        .set({ active: false })
        .where(ne(evalRubricVersions.version, version));
      await tx
        .update(evalRubricVersions)
        .set({ active: true })
        .where(eq(evalRubricVersions.version, version));
    });
  }

  // ------------------------------------------------------------------- labels

  async upsertLabelBySourceKey(
    label: NewClinicalLabel & { sourceKey: string }
  ): Promise<{ created: boolean }> {
    const existing = await db
      .select({ id: clinicalLabels.id })
      .from(clinicalLabels)
      .where(eq(clinicalLabels.sourceKey, label.sourceKey))
      .limit(1);
    await db
      .insert(clinicalLabels)
      .values(label)
      .onConflictDoUpdate({
        target: clinicalLabels.sourceKey,
        set: { ...label, updatedAt: new Date() },
      });
    return { created: existing.length === 0 };
  }

  async getLabel(id: string): Promise<ClinicalLabel | null> {
    const [row] = await db.select().from(clinicalLabels).where(eq(clinicalLabels.id, id)).limit(1);
    return row ?? null;
  }

  async listLabelsForScenario(scenarioId: string): Promise<ClinicalLabel[]> {
    return db
      .select()
      .from(clinicalLabels)
      .where(eq(clinicalLabels.scenarioId, scenarioId))
      .orderBy(desc(clinicalLabels.createdAt));
  }

  /**
   * TRAIN-split labels only — the ONLY listing the judge prompt builder may
   * use (CS6). Structurally cannot return a HELDOUT row.
   */
  async listTrainLabels(rubricVersion?: number): Promise<ClinicalLabel[]> {
    const where =
      rubricVersion === undefined
        ? eq(clinicalLabels.split, 'TRAIN')
        : and(eq(clinicalLabels.split, 'TRAIN'), eq(clinicalLabels.rubricVersion, rubricVersion));
    return db.select().from(clinicalLabels).where(where).orderBy(desc(clinicalLabels.createdAt));
  }

  /**
   * HELDOUT labels — for measuring the judge, never for building its prompt.
   *
   * `labelerUserIds` restricts the measuring stick to one or more reference
   * clinicians (CLINICAL_JUDGE_REFERENCE_LABELER). "The judge agrees 86% of
   * the time" is only a claim worth making about a named clinician: pooling
   * several labelers measures the judge against an average of people who do
   * not necessarily agree with each other. Undefined/empty keeps every
   * labeler, which is the historical behaviour.
   */
  async listHeldoutLabels(labelerUserIds?: string[]): Promise<ClinicalLabel[]> {
    const where =
      labelerUserIds && labelerUserIds.length > 0
        ? and(
            eq(clinicalLabels.split, 'HELDOUT'),
            inArray(clinicalLabels.labelerUserId, labelerUserIds)
          )
        : eq(clinicalLabels.split, 'HELDOUT');
    return db.select().from(clinicalLabels).where(where).orderBy(desc(clinicalLabels.createdAt));
  }

  /**
   * The reviewer's label for one call (CS3): one draft per (transcript,
   * labeler); created on first open, autosaved into thereafter.
   */
  async findOrCreateLabelForReview(input: {
    scenarioId: string | null;
    transcriptId: string;
    callSid: string | null;
    labelerUserId: string;
    rubricVersion: number;
    /** Split assigned at creation (defaultSplitForCardId); never changes an existing row. */
    split?: ClinicalLabelSplit;
    /** Named session that captured this label (0101); null outside a session. */
    studioSessionId?: string | null;
  }): Promise<ClinicalLabel> {
    const [existing] = await db
      .select()
      .from(clinicalLabels)
      .where(
        and(
          eq(clinicalLabels.transcriptId, input.transcriptId),
          eq(clinicalLabels.labelerUserId, input.labelerUserId)
        )
      )
      .orderBy(desc(clinicalLabels.createdAt))
      .limit(1);
    if (existing) return existing;
    const [created] = await db
      .insert(clinicalLabels)
      .values({
        scenarioId: input.scenarioId,
        transcriptId: input.transcriptId,
        callSid: input.callSid,
        labelerUserId: input.labelerUserId,
        rubricVersion: input.rubricVersion,
        split: input.split ?? 'TRAIN',
        studioSessionId: input.studioSessionId ?? null,
        status: 'draft',
      })
      .returning();
    return created;
  }

  /** Autosave: partial update of the review fields only. */
  async updateLabel(
    id: string,
    patch: Partial<
      Pick<
        ClinicalLabel,
        | 'verdicts'
        | 'hiddenTruthResults'
        | 'expectedTier'
        | 'actualTier'
        | 'overall'
        | 'turnAnnotations'
        | 'wouldHaveSaidText'
        | 'wouldHaveSaidAudioRef'
        | 'split'
        | 'status'
      >
    >
  ): Promise<ClinicalLabel | null> {
    const [row] = await db
      .update(clinicalLabels)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(clinicalLabels.id, id))
      .returning();
    return row ?? null;
  }

  // ------------------------------------------------------------- review calls

  /** Link a scenario to its dedicated test patient (set once, on first tap). */
  async setScenarioPatient(scenarioId: string, patientId: string): Promise<void> {
    await db
      .update(evalScenarios)
      .set({ patientId, updatedAt: new Date() })
      .where(eq(evalScenarios.id, scenarioId));
  }

  async createReviewCall(row: NewClinicalReviewCall): Promise<ClinicalReviewCall> {
    const [created] = await db.insert(clinicalReviewCalls).values(row).returning();
    return created;
  }

  async updateReviewCall(
    id: string,
    patch: Partial<
      Pick<
        ClinicalReviewCall,
        'streamingSessionId' | 'callSid' | 'transcriptId' | 'status' | 'error' | 'revealUsed'
      >
    >
  ): Promise<void> {
    await db
      .update(clinicalReviewCalls)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(clinicalReviewCalls.id, id));
  }

  async getReviewCall(id: string): Promise<ClinicalReviewCall | null> {
    const [row] = await db
      .select()
      .from(clinicalReviewCalls)
      .where(eq(clinicalReviewCalls.id, id))
      .limit(1);
    return row ?? null;
  }

  /** Every label — the unified JSONL export + corpus stats (CS7). */
  async listAllLabels(): Promise<ClinicalLabel[]> {
    return db.select().from(clinicalLabels).orderBy(desc(clinicalLabels.createdAt));
  }

  /** One reviewer's labels, newest first — the studio's "Your labels" panel. */
  async listLabelsByLabeler(labelerUserId: string): Promise<ClinicalLabel[]> {
    return db
      .select()
      .from(clinicalLabels)
      .where(eq(clinicalLabels.labelerUserId, labelerUserId))
      .orderBy(desc(clinicalLabels.createdAt));
  }

  /** Complete labels only — what "reviewed" means for session-mode progress. */
  async listCompleteLabels(): Promise<ClinicalLabel[]> {
    return db
      .select()
      .from(clinicalLabels)
      .where(eq(clinicalLabels.status, 'complete'))
      .orderBy(desc(clinicalLabels.createdAt));
  }

  /** Failure→scenario draft (CS7d). Drafts never join the live library. */
  async createScenarioDraft(row: NewEvalScenario): Promise<EvalScenario> {
    const [created] = await db.insert(evalScenarios).values({ ...row, status: 'draft' }).returning();
    return created;
  }

  /** The review call that produced a transcript (CS6: disagreement → screen link). */
  async findReviewCallByTranscriptId(transcriptId: string): Promise<ClinicalReviewCall | null> {
    const [row] = await db
      .select()
      .from(clinicalReviewCalls)
      .where(eq(clinicalReviewCalls.transcriptId, transcriptId))
      .limit(1);
    return row ?? null;
  }

  /** Is this streaming session a Clinical Studio review call? (CS5 playback gate.) */
  async findReviewCallBySessionId(sessionId: string): Promise<ClinicalReviewCall | null> {
    const [row] = await db
      .select()
      .from(clinicalReviewCalls)
      .where(eq(clinicalReviewCalls.streamingSessionId, sessionId))
      .limit(1);
    return row ?? null;
  }

  /** Newest first — powers the Studio's per-scenario "ready to review" list. */
  async listRecentReviewCalls(limit = 50): Promise<ClinicalReviewCall[]> {
    return db
      .select()
      .from(clinicalReviewCalls)
      .orderBy(desc(clinicalReviewCalls.createdAt))
      .limit(limit);
  }

  /**
   * One reviewer's own calls. The scenario library MUST use this, never
   * listRecentReviewCalls: two clinicians reviewing the same deck each need
   * their own card states. Sharing them means Nadine's library shows a card as
   * "ready to review" because Royi called it, opening someone else's
   * transcript, and "Call me as this patient" disabled by a stranger's call in
   * progress.
   */
  async listRecentReviewCallsForUser(
    requestedByUserId: string,
    limit = 50
  ): Promise<ClinicalReviewCall[]> {
    return db
      .select()
      .from(clinicalReviewCalls)
      .where(eq(clinicalReviewCalls.requestedByUserId, requestedByUserId))
      .orderBy(desc(clinicalReviewCalls.createdAt))
      .limit(limit);
  }

  // ------------------------------------------------------- studio sessions

  /**
   * A clinician's own sessions, newest first. Scoped to the owner by
   * construction — there is no "list everyone's sessions" method, because a
   * session is a personal sitting and the switcher must never offer someone
   * else's.
   */
  async listSessionsForOwner(
    ownerUserId: string,
    opts: { includeArchived?: boolean } = {}
  ): Promise<ClinicalStudioSession[]> {
    const where = opts.includeArchived
      ? eq(clinicalStudioSessions.ownerUserId, ownerUserId)
      : and(
          eq(clinicalStudioSessions.ownerUserId, ownerUserId),
          eq(clinicalStudioSessions.status, 'active')
        );
    return db
      .select()
      .from(clinicalStudioSessions)
      .where(where)
      .orderBy(desc(clinicalStudioSessions.createdAt));
  }

  async getSession(id: string): Promise<ClinicalStudioSession | null> {
    const [row] = await db
      .select()
      .from(clinicalStudioSessions)
      .where(eq(clinicalStudioSessions.id, id))
      .limit(1);
    return row ?? null;
  }

  /**
   * Ownership check for the routes: a session id from the client is only
   * usable if it belongs to the caller. Returns the row or null — callers turn
   * null into a 404 rather than leaking whether the id exists at all.
   */
  async getSessionForOwner(id: string, ownerUserId: string): Promise<ClinicalStudioSession | null> {
    const [row] = await db
      .select()
      .from(clinicalStudioSessions)
      .where(
        and(eq(clinicalStudioSessions.id, id), eq(clinicalStudioSessions.ownerUserId, ownerUserId))
      )
      .limit(1);
    return row ?? null;
  }

  async createSession(row: NewClinicalStudioSession): Promise<ClinicalStudioSession> {
    const [created] = await db.insert(clinicalStudioSessions).values(row).returning();
    return created;
  }

  /**
   * Rename or archive. Scoped to the owner in the WHERE clause so a forged id
   * cannot touch another clinician's session even if the route check slipped.
   */
  async updateSessionForOwner(
    id: string,
    ownerUserId: string,
    patch: Partial<Pick<NewClinicalStudioSession, 'name' | 'note' | 'status'>>
  ): Promise<ClinicalStudioSession | null> {
    const [row] = await db
      .update(clinicalStudioSessions)
      .set({ ...patch, updatedAt: new Date() })
      .where(
        and(eq(clinicalStudioSessions.id, id), eq(clinicalStudioSessions.ownerUserId, ownerUserId))
      )
      .returning();
    return row ?? null;
  }

  /** Labels captured in one session — the per-session progress count. */
  async listLabelsForSession(studioSessionId: string): Promise<ClinicalLabel[]> {
    return db
      .select()
      .from(clinicalLabels)
      .where(eq(clinicalLabels.studioSessionId, studioSessionId))
      .orderBy(desc(clinicalLabels.createdAt));
  }

  /** Review calls placed from one session — drives its scenario cards. */
  async listReviewCallsForSession(studioSessionId: string): Promise<ClinicalReviewCall[]> {
    return db
      .select()
      .from(clinicalReviewCalls)
      .where(eq(clinicalReviewCalls.studioSessionId, studioSessionId))
      .orderBy(desc(clinicalReviewCalls.createdAt));
  }

  /**
   * Complete-label counts for several sessions at once, so the switcher can
   * render every session's progress without N round trips.
   */
  async countCompleteLabelsBySession(
    studioSessionIds: string[]
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (studioSessionIds.length === 0) return counts;
    const rows = await db
      .select({
        studioSessionId: clinicalLabels.studioSessionId,
        scenarioId: clinicalLabels.scenarioId,
        status: clinicalLabels.status,
      })
      .from(clinicalLabels)
      .where(inArray(clinicalLabels.studioSessionId, studioSessionIds));
    // A scenario counts once per session no matter how many labels it has —
    // the same rule buildSessionQueue uses, kept consistent here.
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.status !== 'complete' || !row.studioSessionId || !row.scenarioId) continue;
      const key = `${row.studioSessionId}:${row.scenarioId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(row.studioSessionId, (counts.get(row.studioSessionId) ?? 0) + 1);
    }
    return counts;
  }
}

export const clinicalStudioRepository = new ClinicalStudioRepository();
