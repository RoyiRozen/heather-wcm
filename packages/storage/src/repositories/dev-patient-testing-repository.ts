import { eq } from 'drizzle-orm';
import {
  db,
  devPatientStateCheckpoints,
  devPatientTimeOverrides,
  pool,
  type DevPatientStateCheckpoint,
  type DevPatientTimeOverride,
} from '../db';
import { createLogger } from '../../../common/src/logger';
import type { PoolClient } from 'pg';
import {
  buildProtocolReviewRollbackPlan,
  findUnattachedCallArtifacts,
  resolveProtocolReviewCall,
} from '../lib/dev-protocol-review';
import { streamingSessionRepository } from './streaming-session-repository';
import { transcriptRepository } from './transcript-repository';

const logger = createLogger('dev-patient-testing-repository');

/** Object rows for one table out of a captured patient snapshot. */
function capturedRowsOf(
  snapshot: Record<string, unknown[]> | null | undefined,
  table: string
): Array<Record<string, unknown>> {
  return (snapshot?.[table] || []).filter(
    (row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object'
  );
}

const PATIENT_SCOPED_TABLES = [
  'conversation_triage_decisions',
  'conversation_audit_findings',
  'conversation_audit_runs',
  'patient_status_summary_runs',
  'patient_conversation_loops',
  'patient_memory_events',
  'patient_memory_topic_state',
  'patient_memory_v2_runs',
  'pending_items',
  'interaction_checklists',
  'ai_interactions',
  'clinical_concern_observations',
  'escalations',
  'clinical_concerns',
  'weight_logs',
  'medication_changes',
  'messages',
  'call_recordings',
  'call_records',
  'transcripts',
  'streaming_sessions',
] as const;

export const PROTOCOL_REVIEW_CORE_STEPS = [
  { day: 0, variant: 'onboarding', label: 'Onboarding', purpose: 'Orientation, caregiver, weight technique, medication reconciliation, and 7-day visit.' },
  { day: 2, variant: 'fill_check', label: 'Fill check', purpose: 'Confirm prescriptions were picked up and identify barriers.' },
  { day: 3, variant: 'teach_back', label: 'Teach-back', purpose: 'Confirm zone knowledge using the overnight weight-gain scenario.' },
  { day: 4, variant: 'base', label: 'Base check-in', purpose: 'Standard recovery and symptom check-in.' },
  { day: 5, variant: 'appointment_support', label: 'Appointment support', purpose: 'Verify the 7-day visit and attendance plan.' },
  { day: 7, variant: 'gdmt_check', label: 'GDMT check', purpose: 'Assess titration readiness and tolerability.' },
  { day: 14, variant: 'base', label: 'Base check-in', purpose: 'Continue recovery monitoring.' },
  { day: 21, variant: 'base', label: 'Base check-in', purpose: 'Continue recovery monitoring.' },
  { day: 35, variant: 'base', label: 'Base check-in', purpose: 'Continue recovery monitoring.' },
  { day: 42, variant: 'graduation', label: 'Graduation', purpose: 'Recap, self-management reinforcement, and handoff.' },
] as const;

/**
 * Kept when a patient's history is cleared. The clear sweeps every table with a
 * `patient_id` column, so anything that is not history has to be named here.
 *
 * `patient_protocols` is the patient's care plan, not their history: which
 * journey they are enrolled on and every call and text scheduled for them.
 * Clearing it wiped the enrolment and — because
 * scheduled_protocol_touchpoints.patient_protocol_id is ON DELETE CASCADE —
 * silently took the whole schedule with it. Starting a test-lab review is not a
 * reason to unenrol someone, so the plan now survives. Note the flip side: a
 * patient's real pending touchpoints stay scheduled during a simulated run, and
 * the scheduler will still place those calls.
 */
const PROFILE_TABLES_PRESERVED_ON_HISTORY_CLEAR = [
  'hf_patient_profiles',
  'medications',
  'consent_audit_log',
  'consents',
  'escalation_targets',
  'patient_protocols',
] as const;

const INTERACTION_CASE_CONTEXT_KEYS = new Set([
  'careStage',
  'careStageLabel',
  'lastSessionAt',
  'lastSessionSummary',
  'symptomTrajectory',
  'openActions',
  'openQuestions',
  'stageReminders',
  'recentMemory',
  'recentChanges',
  'lastConversationSummary',
  'conversationSummary',
  'openItems',
  'trialCanonicalWeightLogId',
  'trialCanonicalEscalationId',
]);

export function clearInteractionFieldsFromCaseContext(caseContext?: string | null): string | null {
  if (!caseContext) return caseContext ?? null;
  try {
    const parsed = JSON.parse(caseContext) as Record<string, unknown>;
    for (const key of INTERACTION_CASE_CONTEXT_KEYS) delete parsed[key];
    return JSON.stringify(parsed);
  } catch {
    // Preserve malformed/raw case documents rather than risking profile loss.
    return caseContext;
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export class DevPatientTestingRepository {
  private async capturePatientSnapshot(patientId: string): Promise<Record<string, unknown[]>> {
    const client = await pool.connect();
    try {
      return this.capturePatientSnapshotWithClient(client, patientId);
    } finally { client.release(); }
  }

  private async capturePatientSnapshotWithClient(
    client: PoolClient,
    patientId: string
  ): Promise<Record<string, unknown[]>> {
    const snapshot: Record<string, unknown[]> = {};
    for (const table of PATIENT_SCOPED_TABLES) {
      const exists = await client.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        [`public.${table}`]
      );
      if (!exists.rows[0]?.exists) {
        snapshot[table] = [];
        continue;
      }
      const result = await client.query<{ row: unknown }>(
        `SELECT to_jsonb(t) AS row FROM "${table}" t WHERE patient_id = $1`,
        [patientId]
      );
      snapshot[table] = result.rows.map((row) => row.row);
    }
    return snapshot;
  }

  private plannedAt(dayZeroAt: Date, protocolDay: number, hour = 9): Date {
    const result = new Date(dayZeroAt);
    result.setDate(result.getDate() + protocolDay);
    result.setHours(hour, 0, 0, 0);
    return result;
  }

  async getProtocolReview(patientId: string): Promise<{ run: any; steps: any[] } | null> {
    const client = await pool.connect();
    try {
      const run = await client.query('SELECT * FROM dev_protocol_review_runs WHERE patient_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 1', [patientId, 'active']);
      if (!run.rows[0]) return null;
      // Each step carries the continuity note generated from ITS OWN call, so the
      // test lab can show Day 0's summary on Day 0 and Day 3's on Day 3. Before
      // 0065 there was a single row per patient, so every checkpoint displayed
      // the same (latest) note and each new call overwrote the last.
      //
      // It also carries the DAY it belongs to, once that day has closed: a day
      // can hold a retry or a callback as well as the checkpoint call, and the
      // per-call note alone made the rest of the day invisible. Matched on the
      // step's simulated date, which is what the day rollup is keyed by.
      const steps = await client.query(
        `SELECT s.*,
                cs.summary     AS call_summary,
                cs.structured  AS call_summary_structured,
                cs.generated_at AS call_summary_generated_at,
                cs.model       AS call_summary_model,
                ds.summary     AS day_summary,
                ds.structured  AS day_summary_structured,
                ds.call_count  AS day_summary_call_count,
                ds.closed_reason AS day_summary_closed_reason,
                ds.generated_at  AS day_summary_generated_at,
                ds.model         AS day_summary_model
           FROM dev_protocol_review_steps s
           LEFT JOIN patient_call_summaries cs
                  ON cs.source_transcript_id = s.transcript_id
           LEFT JOIN patient_day_summaries ds
                  ON ds.patient_id = s.patient_id
                 AND ds.day = to_char(s.planned_at, 'YYYY-MM-DD')
          WHERE s.run_id = $1
          ORDER BY s.planned_at, s.step_order`,
        [run.rows[0].id]
      );
      return { run: run.rows[0], steps: steps.rows };
    } finally { client.release(); }
  }

  async startProtocolReview(patientId: string, dayZeroAt: Date, userId?: string | null) {
    await this.clearPatientHistory(patientId);
    const baseline = await this.capturePatientSnapshot(patientId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("UPDATE dev_protocol_review_runs SET status = 'restarted', updated_at = NOW() WHERE patient_id = $1 AND status = 'active'", [patientId]);
      const run = await client.query(
        `INSERT INTO dev_protocol_review_runs (patient_id, day_zero_at, created_by_user_id)
         VALUES ($1, $2, $3) RETURNING *`, [patientId, dayZeroAt, userId || null]
      );
      for (const [index, definition] of PROTOCOL_REVIEW_CORE_STEPS.entries()) {
        await client.query(
          `INSERT INTO dev_protocol_review_steps (run_id, patient_id, step_order, kind, status, protocol_day, planned_at, variant, label, purpose, pre_snapshot)
           VALUES ($1,$2,$3,'core',$4,$5,$6,$7,$8,$9,$10)`,
          [run.rows[0].id, patientId, index + 1, index === 0 ? 'ready' : 'locked', definition.day, this.plannedAt(dayZeroAt, definition.day), definition.variant, definition.label, definition.purpose, JSON.stringify(baseline)]
        );
      }
      await client.query('COMMIT');
      await this.setTimeOverride(patientId, this.plannedAt(dayZeroAt, 0), userId);
      return this.getProtocolReview(patientId);
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async selectProtocolReviewStep(patientId: string, stepId: string, userId?: string | null) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step) throw new Error('Protocol review step not found');
    if (step.status === 'locked') throw new Error('Complete the preceding checkpoint first');
    // Selecting a checkpoint changes the simulated clock and UI focus only.
    // Restoring a patient-wide snapshot here used to erase ordinary calls made
    // after the snapshot (especially callbacks) even though no rerun occurred.
    await this.setTimeOverride(patientId, new Date(step.planned_at), userId);
    await pool.query('UPDATE dev_protocol_review_runs SET current_step_order = $2, updated_at = NOW() WHERE id = $1', [review.run.id, step.step_order]);
    return this.getProtocolReview(patientId);
  }

  async prepareProtocolReviewStep(patientId: string, stepId: string, userId?: string | null) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step || step.status === 'locked') throw new Error('Checkpoint is not ready');
    if (step.status === 'completed' || step.status === 'not_reached' || step.status === 'call_failed') {
      await this.invalidateProtocolReviewFrom(patientId, stepId, userId);
    }
    const refreshed = await this.getProtocolReview(patientId);
    const ready = refreshed!.steps.find((row) => row.id === stepId)!;
    await this.setTimeOverride(patientId, new Date(ready.planned_at), userId);
    await pool.query("UPDATE dev_protocol_review_steps SET status = 'calling', updated_at = NOW() WHERE id = $1", [stepId]);
    return ready;
  }

  async attachProtocolReviewSession(patientId: string, stepId: string, sessionId: string) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step) throw new Error('Protocol review step not found');
    if (step.status !== 'calling') throw new Error('Start this checkpoint before attaching a call');
    if (step.session_id) throw new Error('This checkpoint already has a launched call');

    const session = await streamingSessionRepository.findById(sessionId);
    if (!session || session.patientId !== patientId || session.direction !== 'outbound') {
      throw new Error('The launched call session does not belong to this patient');
    }
    if (session.startedAt.getTime() < new Date(step.updated_at).getTime()) {
      throw new Error('Only the outbound call launched for this checkpoint can be attached');
    }
    const alreadyAttached = await pool.query(
      'SELECT id FROM dev_protocol_review_steps WHERE session_id = $1 AND id <> $2 LIMIT 1',
      [sessionId, stepId]
    );
    if (alreadyAttached.rows[0]) throw new Error('This call is already attached to another checkpoint');

    await pool.query(
      'UPDATE dev_protocol_review_steps SET session_id = $2, updated_at = NOW() WHERE id = $1',
      [stepId, sessionId]
    );
    return this.getProtocolReview(patientId);
  }

  async resolveProtocolReviewTranscript(patientId: string, stepId: string) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step) throw new Error('Protocol review step not found');
    if (!step.session_id) throw new Error('No call is attached to this checkpoint');

    const session = await streamingSessionRepository.findById(step.session_id);
    if (!session || session.patientId !== patientId) {
      throw new Error('The checkpoint call session could not be found');
    }
    const baselineTranscriptIds = Array.isArray(step.pre_snapshot?.transcripts)
      ? step.pre_snapshot.transcripts
          .map((row: unknown) =>
            row && typeof row === 'object' && 'id' in row ? String(row.id) : null
          )
          .filter((id: string | null): id is string => Boolean(id))
      : [];
    const transcripts = await transcriptRepository.findByPatientIdAndChannel(patientId, 'voice');
    const resolution = resolveProtocolReviewCall(
      patientId,
      session,
      transcripts,
      baselineTranscriptIds
    );
    if (resolution.state === 'pending') {
      throw new Error('The checkpoint call is still active or has not finished finalizing');
    }
    return { session, ...resolution };
  }

  async completeProtocolReviewStep(patientId: string, stepId: string, sessionId?: string | null, transcriptId?: string | null, memoryRunId?: string | null) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step) throw new Error('Protocol review step not found');
    const postSnapshot = await this.capturePatientSnapshot(patientId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE dev_protocol_review_steps SET status = 'completed', session_id = COALESCE($2, session_id), transcript_id = COALESCE($3, transcript_id), memory_run_id = COALESCE($4, memory_run_id), post_snapshot = $5, updated_at = NOW() WHERE id = $1`, [stepId, sessionId || null, transcriptId || null, memoryRunId || null, JSON.stringify(postSnapshot)]);
      const next = review.steps.find((candidate) => candidate.kind === 'core' && candidate.step_order === step.step_order + 1);
      if (next) await client.query("UPDATE dev_protocol_review_steps SET status = 'ready', pre_snapshot = $2, updated_at = NOW() WHERE id = $1 AND status = 'locked'", [next.id, JSON.stringify(postSnapshot)]);
      // Only CORE checkpoints advance the run's progress counters. Drills use a
      // step_order of 100+, so counting them here would corrupt the "furthest
      // completed X of 10" progress (e.g. jump it to 101). current_step_order is
      // still moved so the just-processed step (core or drill) stays selected.
      if (step.kind === 'core') {
        await client.query('UPDATE dev_protocol_review_runs SET current_step_order = $2, furthest_completed_order = GREATEST(furthest_completed_order, $2), updated_at = NOW() WHERE id = $1', [review.run.id, step.step_order]);
      } else {
        await client.query('UPDATE dev_protocol_review_runs SET current_step_order = $2, updated_at = NOW() WHERE id = $1', [review.run.id, step.step_order]);
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    return this.getProtocolReview(patientId);
  }

  async completeProtocolReviewTerminalAttempt(
    patientId: string,
    stepId: string,
    sessionId: string,
    outcome: 'not_reached' | 'call_failed',
    transcriptId?: string | null
  ) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step) throw new Error('Protocol review step not found');
    const postSnapshot = await this.capturePatientSnapshot(patientId);
    await pool.query(
      `UPDATE dev_protocol_review_steps
          SET status = $5,
              session_id = $2,
              transcript_id = $3,
              memory_run_id = NULL,
              post_snapshot = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [stepId, sessionId, transcriptId || null, JSON.stringify(postSnapshot), outcome]
    );
    await pool.query(
      'UPDATE dev_protocol_review_runs SET current_step_order = $2, updated_at = NOW() WHERE id = $1',
      [review.run.id, step.step_order]
    );
    return this.getProtocolReview(patientId);
  }

  async invalidateProtocolReviewFrom(patientId: string, stepId: string, userId?: string | null) {
    const review = await this.getProtocolReview(patientId);
    const step = review?.steps.find((row) => row.id === stepId);
    if (!review || !step) throw new Error('Protocol review step not found');
    const invalidatedSteps = review.steps.filter(
      (candidate) => candidate.step_order >= step.step_order
    );
    await this.rollbackProtocolReviewAttempts(patientId, step.pre_snapshot, invalidatedSteps);
    await this.setTimeOverride(patientId, new Date(step.planned_at), userId);
    await pool.query(`UPDATE dev_protocol_review_steps SET status = CASE WHEN id = $2 THEN 'ready' ELSE 'locked' END, session_id = NULL, transcript_id = NULL, memory_run_id = NULL, post_snapshot = NULL, updated_at = NOW() WHERE run_id = $1 AND step_order >= $3`, [review.run.id, stepId, step.step_order]);
    await pool.query('UPDATE dev_protocol_review_runs SET current_step_order = $2, furthest_completed_order = LEAST(furthest_completed_order, $2 - 1), updated_at = NOW() WHERE id = $1', [review.run.id, step.step_order]);
    return this.getProtocolReview(patientId);
  }

  private async rollbackProtocolReviewAttempts(
    patientId: string,
    preSnapshot: Record<string, unknown[]> | null,
    steps: any[]
  ): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM patients WHERE id = $1 FOR UPDATE', [patientId]);
      const currentSnapshot = await this.capturePatientSnapshotWithClient(client, patientId);
      const latestCompletedSnapshot = [...steps]
        .sort((left, right) => right.step_order - left.step_order)
        .find((candidate) => candidate.post_snapshot)?.post_snapshot as
          | Record<string, unknown[]>
          | undefined;

      const sessionIds = new Set<string>(
        steps.map((candidate) => candidate.session_id).filter((id): id is string => typeof id === 'string')
      );
      const transcriptIds = new Set<string>(
        steps.map((candidate) => candidate.transcript_id).filter((id): id is string => typeof id === 'string')
      );

      // Calls that were never attached to a checkpoint still have to go.
      //
      // Ownership above is inferred ONLY from step.session_id / step.transcript_id,
      // so a call launched from the Test Lab without attaching (or one whose
      // attach failed) was invisible to redo: the transcript survived, and since
      // the live greeting gate asks "does ANY voice transcript exist for this
      // patient" (resolveReturningCheckIn → hasTranscriptBefore), a redone Day 0
      // still opened with "Hi, it's Heather again" instead of the full first-call
      // introduction. Observed on the Mock Patient with 7 orphaned transcripts,
      // none of which any step pointed at.
      //
      // The pre_snapshot IS the definition of "before this checkpoint", so any
      // patient-scoped transcript/session not in it belongs to a discarded
      // attempt. Everything downstream of them is then swept by the existing
      // ownership pass (transcript_id / session_id / call_sid references).
      const orphanTranscriptIds = findUnattachedCallArtifacts(
        'transcripts',
        preSnapshot,
        currentSnapshot,
        transcriptIds
      );
      const orphanSessionIds = findUnattachedCallArtifacts(
        'streaming_sessions',
        preSnapshot,
        currentSnapshot,
        sessionIds
      );
      for (const id of orphanTranscriptIds) transcriptIds.add(id);
      for (const id of orphanSessionIds) sessionIds.add(id);
      if (orphanTranscriptIds.length > 0 || orphanSessionIds.length > 0) {
        logger.info('Reclaimed unattached calls during protocol review rollback', {
          patientId,
          orphanTranscripts: orphanTranscriptIds.length,
          orphanSessions: orphanSessionIds.length,
        });
      }
      const memoryRunIds = new Set<string>(
        steps.map((candidate) => candidate.memory_run_id).filter((id): id is string => typeof id === 'string')
      );
      const currentRows = (table: string) =>
        (currentSnapshot[table] || []).filter(
          (row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object'
        );
      const capturedRows = capturedRowsOf;
      const stringIds = (value: unknown): string[] =>
        Array.isArray(value)
          ? value.filter((id): id is string => typeof id === 'string')
          : [];
      const sameIds = (left: string[], right: string[]): boolean => {
        const leftSet = new Set(left);
        const rightSet = new Set(right);
        return leftSet.size === rightSet.size && [...leftSet].every((id) => rightSet.has(id));
      };
      const callSids = new Set<string>();
      for (const row of currentRows('streaming_sessions')) {
        if (typeof row.id === 'string' && sessionIds.has(row.id)) {
          if (typeof row.call_sid === 'string') callSids.add(row.call_sid);
          if (typeof row.transcript_id === 'string') transcriptIds.add(row.transcript_id);
        }
      }
      for (const row of currentRows('patient_memory_v2_runs')) {
        if (
          typeof row.id === 'string' &&
          (memoryRunIds.has(row.id) ||
            (typeof row.source_transcript_id === 'string' && transcriptIds.has(row.source_transcript_id)))
        ) {
          memoryRunIds.add(row.id);
        }
      }
      const memoryEventIds = new Set<string>();
      const escalationIds = new Set<string>();
      const concernObservationIds = new Set<string>();
      for (const row of currentRows('patient_memory_events')) {
        if (
          typeof row.id === 'string' &&
          ((typeof row.run_id === 'string' && memoryRunIds.has(row.run_id)) ||
            (typeof row.source_transcript_id === 'string' && transcriptIds.has(row.source_transcript_id)))
        ) {
          memoryEventIds.add(row.id);
        }
      }
      for (const row of currentRows('escalations')) {
        if (
          typeof row.id === 'string' &&
          typeof row.transcript_id === 'string' &&
          transcriptIds.has(row.transcript_id)
        ) {
          escalationIds.add(row.id);
        }
      }
      for (const row of currentRows('clinical_concern_observations')) {
        if (
          typeof row.id === 'string' &&
          ((typeof row.transcript_id === 'string' && transcriptIds.has(row.transcript_id)) ||
            (typeof row.escalation_id === 'string' && escalationIds.has(row.escalation_id)))
        ) {
          concernObservationIds.add(row.id);
        }
      }

      const concernIds = new Set<string>();
      const preConcerns = new Set(
        capturedRows(preSnapshot, 'clinical_concerns')
          .map((row) => row.id)
          .filter((id): id is string => typeof id === 'string')
      );
      for (const observation of currentRows('clinical_concern_observations')) {
        if (
          typeof observation.id !== 'string' ||
          !concernObservationIds.has(observation.id) ||
          typeof observation.concern_id !== 'string'
        ) continue;
        const concernId = observation.concern_id;
        const preObservationIds = capturedRows(preSnapshot, 'clinical_concern_observations')
          .filter((row) => row.concern_id === concernId && typeof row.id === 'string')
          .map((row) => row.id as string);
        const postObservationIds = capturedRows(
          latestCompletedSnapshot,
          'clinical_concern_observations'
        )
          .filter((row) => row.concern_id === concernId && typeof row.id === 'string')
          .map((row) => row.id as string);
        const nonOwnedPostIds = postObservationIds.filter((id) => !concernObservationIds.has(id));
        if (
          (!preConcerns.has(concernId) && nonOwnedPostIds.length === 0) ||
          (preConcerns.has(concernId) && sameIds(nonOwnedPostIds, preObservationIds))
        ) {
          concernIds.add(concernId);
        }
      }

      const explicitOwnedIds: Record<string, Set<string>> = {
        streaming_sessions: sessionIds,
        transcripts: transcriptIds,
        call_records: new Set<string>(),
        call_recordings: new Set<string>(),
        clinical_concerns: concernIds,
        clinical_concern_observations: concernObservationIds,
      };
      for (const table of PATIENT_SCOPED_TABLES) {
        const owned = explicitOwnedIds[table] ?? new Set<string>();
        for (const row of currentRows(table)) {
          if (typeof row.id !== 'string') continue;
          const sourceMemoryIds = stringIds(row.source_memory_event_ids);
          const directlyOwned =
            (typeof row.session_id === 'string' && sessionIds.has(row.session_id)) ||
            (typeof row.transcript_id === 'string' && transcriptIds.has(row.transcript_id)) ||
            (typeof row.source_transcript_id === 'string' && transcriptIds.has(row.source_transcript_id)) ||
            (typeof row.run_id === 'string' && memoryRunIds.has(row.run_id)) ||
            (typeof row.memory_run_id === 'string' && memoryRunIds.has(row.memory_run_id)) ||
            (typeof row.escalation_id === 'string' && escalationIds.has(row.escalation_id)) ||
            (typeof row.call_sid === 'string' && callSids.has(row.call_sid)) ||
            (typeof row.twilio_call_sid === 'string' && callSids.has(row.twilio_call_sid));
          let safelyOwnedThroughMemory = false;
          if (sourceMemoryIds.some((id) => memoryEventIds.has(id))) {
            const preRow = capturedRows(preSnapshot, table).find((candidate) => candidate.id === row.id);
            const postRow = capturedRows(latestCompletedSnapshot, table).find(
              (candidate) => candidate.id === row.id
            );
            const preSourceIds = stringIds(preRow?.source_memory_event_ids);
            const postSourceIds = stringIds(postRow?.source_memory_event_ids);
            const nonOwnedPostIds = postSourceIds.filter((id) => !memoryEventIds.has(id));
            // A shared summary/loop can be restored only when the non-checkpoint
            // sources are exactly the ones that existed before the attempt. If
            // a callback contributed before post_snapshot capture, preserve it.
            safelyOwnedThroughMemory = preRow
              ? Boolean(postRow) && sameIds(nonOwnedPostIds, preSourceIds)
              : Boolean(postRow) && nonOwnedPostIds.length === 0;
          }
          const isOwned = directlyOwned || safelyOwnedThroughMemory;
          if (isOwned) owned.add(row.id);
        }
        if (owned.size > 0 || explicitOwnedIds[table]) explicitOwnedIds[table] = owned;
      }

      const plan = buildProtocolReviewRollbackPlan(
        PATIENT_SCOPED_TABLES,
        preSnapshot,
        latestCompletedSnapshot,
        currentSnapshot,
        explicitOwnedIds
      );

      // Anything still pointing at a transcript that is about to be deleted must
      // go with it. The ownership pass above can miss a row — an escalation
      // raised mid-call by the 911 safety net is one — and the transcript delete
      // then fails on escalations_transcript_id_transcripts_id_fk, which aborts
      // the whole transaction.
      //
      // The visible symptom is a redo that half-applies: the call summary is
      // dropped earlier in the route and is NOT part of this transaction, so it
      // stays deleted, while the checkpoint keeps its 'completed' status and the
      // panel never collapses back to start-call. That is this bug, and it is the
      // third time a row referencing the discarded transcript has broken redo, so
      // sweep by reference rather than relying on ownership inference alone.
      const transcriptDeleteIds = new Set<string>([
        ...(plan.transcripts?.deleteIds ?? []),
        ...transcriptIds,
      ]);
      if (transcriptDeleteIds.size > 0) {
        for (const table of PATIENT_SCOPED_TABLES) {
          if (table === 'transcripts') continue;
          const entry = plan[table] || { deleteIds: [], restoreRows: [], reinsertRows: [] };
          const ids = new Set<string>(entry.deleteIds ?? []);
          const before = ids.size;
          for (const row of currentRows(table)) {
            if (typeof row.id !== 'string' || ids.has(row.id)) continue;
            const ref =
              (typeof row.transcript_id === 'string' && row.transcript_id) ||
              (typeof row.source_transcript_id === 'string' && row.source_transcript_id) ||
              null;
            if (ref && transcriptDeleteIds.has(ref)) ids.add(row.id);
          }
          if (ids.size !== before) {
            // Never restore or re-insert a row we are deleting for this reason.
            const removed = new Set([...ids].filter((id) => !(entry.deleteIds ?? []).includes(id)));
            plan[table] = {
              ...entry,
              deleteIds: [...ids],
              restoreRows: (entry.restoreRows ?? []).filter(
                (row) => typeof row.id !== 'string' || !removed.has(row.id)
              ),
              reinsertRows: (entry.reinsertRows ?? []).filter(
                (row) => typeof row.id !== 'string' || !removed.has(row.id)
              ),
            };
          }
        }
      }

      for (const table of PATIENT_SCOPED_TABLES) {
        const deleteIds = plan[table]?.deleteIds || [];
        if (deleteIds.length > 0) {
          await client.query(
            `DELETE FROM "${table}" WHERE patient_id = $1 AND id::text = ANY($2::text[])`,
            [patientId, deleteIds]
          );
        }
      }

      for (const table of PATIENT_SCOPED_TABLES) {
        const restoreRows = plan[table]?.restoreRows || [];
        if (restoreRows.length === 0) continue;
        const columnsResult = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1
            ORDER BY ordinal_position`,
          [table]
        );
        const assignments = columnsResult.rows
          .map((row) => row.column_name)
          .filter((column) => column !== 'id')
          .map((column) => `${quoteIdentifier(column)} = restored.${quoteIdentifier(column)}`)
          .join(', ');
        for (const row of restoreRows) {
          if (typeof row.id !== 'string' || !assignments) continue;
          await client.query(
            `UPDATE "${table}" AS target
                SET ${assignments}
               FROM jsonb_populate_record(NULL::"${table}", $2::jsonb) AS restored
              WHERE target.patient_id = $1 AND target.id::text = $3`,
            [patientId, JSON.stringify(row), row.id]
          );
        }
      }

      for (const table of [...PATIENT_SCOPED_TABLES].reverse()) {
        for (const row of plan[table]?.reinsertRows || []) {
          await client.query(
            `INSERT INTO "${table}"
             SELECT * FROM jsonb_populate_record(NULL::"${table}", $1::jsonb)
             ON CONFLICT (id) DO NOTHING`,
            [JSON.stringify(row)]
          );
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async addProtocolReviewDrill(patientId: string, afterStepId: string, variant: 'recheck' | 'med_change_safety') {
    const review = await this.getProtocolReview(patientId);
    const anchor = review?.steps.find((row) => row.id === afterStepId);
    if (!review || !anchor || anchor.status !== 'completed') throw new Error('Complete the anchor checkpoint before adding a drill');
    const plannedAt = new Date(anchor.planned_at);
    plannedAt.setDate(plannedAt.getDate() + (variant === 'recheck' ? 1 : 7));
    plannedAt.setHours(variant === 'recheck' ? 9 : 14, 0, 0, 0);
    const id = await pool.query(`INSERT INTO dev_protocol_review_steps (run_id, patient_id, step_order, kind, status, protocol_day, planned_at, variant, label, purpose, pre_snapshot) VALUES ($1,$2,$3,'drill','ready',$4,$5,$6,$7,$8,$9) RETURNING *`, [review.run.id, patientId, 100 + review.steps.filter((step) => step.kind === 'drill').length + 1, anchor.protocol_day + (variant === 'recheck' ? 1 : 7), plannedAt, variant, variant === 'recheck' ? 'Focused re-check' : 'Medication-change safety', variant === 'recheck' ? 'Re-check yesterday\'s yellow-zone signal.' : 'STRONG-HF post-change safety screen.', JSON.stringify(anchor.post_snapshot || anchor.pre_snapshot)]);
    return id.rows[0];
  }

  async getTimeOverride(patientId: string): Promise<DevPatientTimeOverride | undefined> {
    const result = await db
      .select()
      .from(devPatientTimeOverrides)
      .where(eq(devPatientTimeOverrides.patientId, patientId))
      .limit(1);
    return result[0];
  }

  async setTimeOverride(
    patientId: string,
    simulatedNow: Date,
    createdByUserId?: string | null
  ): Promise<DevPatientTimeOverride> {
    const result = await db
      .insert(devPatientTimeOverrides)
      .values({
        patientId,
        simulatedNow,
        createdByUserId: createdByUserId || null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: devPatientTimeOverrides.patientId,
        set: {
          simulatedNow,
          createdByUserId: createdByUserId || null,
          updatedAt: new Date(),
        },
      })
      .returning();
    return result[0];
  }

  async resetTimeOverride(patientId: string): Promise<void> {
    await db.delete(devPatientTimeOverrides).where(eq(devPatientTimeOverrides.patientId, patientId));
  }

  async nowForPatient(
    patientId?: string | null,
    options: { useDevOverride?: boolean } = {}
  ): Promise<Date> {
    // Clinical/runtime callers use wall-clock time unless the current operation
    // explicitly belongs to the patient time-travel test harness. An override is
    // patient-scoped in storage, but it must never silently affect normal calls,
    // scheduled work, or other production-intended activity for that patient.
    if (!patientId || options.useDevOverride !== true) return new Date();
    const override = await this.getTimeOverride(patientId).catch(() => undefined);
    return override?.simulatedNow ?? new Date();
  }

  async listCheckpoints(patientId: string): Promise<DevPatientStateCheckpoint[]> {
    return db
      .select()
      .from(devPatientStateCheckpoints)
      .where(eq(devPatientStateCheckpoints.patientId, patientId));
  }

  async createCheckpoint(
    patientId: string,
    label: string,
    createdByUserId?: string | null
  ): Promise<DevPatientStateCheckpoint> {
    const client = await pool.connect();
    try {
      const snapshot: Record<string, unknown[]> = {};
      for (const table of PATIENT_SCOPED_TABLES) {
        const exists = await client.query<{ exists: boolean }>(
          `SELECT to_regclass($1) IS NOT NULL AS exists`,
          [`public.${table}`]
        );
        if (!exists.rows[0]?.exists) {
          snapshot[table] = [];
          continue;
        }
        const result = await client.query<{ row: unknown }>(
          `SELECT to_jsonb(t) AS row FROM "${table}" t WHERE patient_id = $1`,
          [patientId]
        );
        snapshot[table] = result.rows.map((row) => row.row);
      }

      const inserted = await db
        .insert(devPatientStateCheckpoints)
        .values({
          patientId,
          label: label.trim() || `Checkpoint ${new Date().toISOString()}`,
          snapshot,
          createdByUserId: createdByUserId || null,
        })
        .returning();
      return inserted[0];
    } finally {
      client.release();
    }
  }

  async restoreCheckpoint(checkpointId: string): Promise<DevPatientStateCheckpoint> {
    const checkpointResult = await db
      .select()
      .from(devPatientStateCheckpoints)
      .where(eq(devPatientStateCheckpoints.id, checkpointId))
      .limit(1);
    const checkpoint = checkpointResult[0];
    if (!checkpoint) throw new Error('Checkpoint not found');

    const snapshot = checkpoint.snapshot as Record<string, unknown[]>;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      for (const table of PATIENT_SCOPED_TABLES) {
        const exists = await client.query<{ exists: boolean }>(
          `SELECT to_regclass($1) IS NOT NULL AS exists`,
          [`public.${table}`]
        );
        if (!exists.rows[0]?.exists) continue;
        await client.query(`DELETE FROM "${table}" WHERE patient_id = $1`, [checkpoint.patientId]);
      }

      for (const table of [...PATIENT_SCOPED_TABLES].reverse()) {
        const rows = snapshot[table] || [];
        if (!Array.isArray(rows) || rows.length === 0) continue;
        const exists = await client.query<{ exists: boolean }>(
          `SELECT to_regclass($1) IS NOT NULL AS exists`,
          [`public.${table}`]
        );
        if (!exists.rows[0]?.exists) continue;
        await client.query(
          `INSERT INTO "${table}" SELECT * FROM jsonb_populate_recordset(NULL::"${table}", $1::jsonb)`,
          [JSON.stringify(rows)]
        );
      }

      await client.query('COMMIT');
      logger.info('Restored dev patient checkpoint', {
        patientId: checkpoint.patientId,
        checkpointId,
      });
      return checkpoint;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteCheckpoint(checkpointId: string): Promise<void> {
    await db.delete(devPatientStateCheckpoints).where(eq(devPatientStateCheckpoints.id, checkpointId));
  }

  /**
   * Clear all patient interaction/workflow history while preserving the durable
   * patient/chart profile. This is intentionally restricted to dev routes.
   */
  async clearPatientHistory(patientId: string): Promise<{
    deletedRows: number;
    deletedByTable: Record<string, number>;
    preservedTables: readonly string[];
  }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const patientResult = await client.query<{ case_context: string | null }>(
        'SELECT case_context FROM patients WHERE id = $1 FOR UPDATE',
        [patientId]
      );
      if (!patientResult.rows[0]) throw new Error(`Patient not found: ${patientId}`);

      // Consent history is part of the durable profile/legal record. Unlink it
      // from transcripts before those transcripts are removed.
      const consentAuditExists = await client.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        ['public.consent_audit_log']
      );
      if (consentAuditExists.rows[0]?.exists) {
        await client.query(
          'UPDATE consent_audit_log SET transcript_id = NULL WHERE patient_id = $1',
          [patientId]
        );
      }

      const deletedByTable: Record<string, number> = {};
      const runtimeLogsExist = await client.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        ['public.runtime_logs']
      );
      if (runtimeLogsExist.rows[0]?.exists) {
        const runtimeLogDelete = await client.query(
          `DELETE FROM runtime_logs
           WHERE data->>'patientId' = $1
              OR data->>'patient_id' = $1
              OR call_sid IN (
                SELECT call_records.twilio_call_sid
                  FROM call_records
                 WHERE call_records.patient_id = $2
                   AND call_records.twilio_call_sid IS NOT NULL
              )
              OR call_sid IN (
                SELECT call_recordings.call_sid
                  FROM call_recordings
                 WHERE call_recordings.patient_id = $2
                   AND call_recordings.call_sid IS NOT NULL
              )
              OR session_id IN (
                SELECT streaming_sessions.id::text
                  FROM streaming_sessions
                 WHERE streaming_sessions.patient_id = $2
              )`,
          [patientId, patientId]
        );
        deletedByTable.runtime_logs = runtimeLogDelete.rowCount ?? 0;
      }

      const tableResult = await client.query<{ table_name: string }>(
        `SELECT DISTINCT table_name
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND column_name = 'patient_id'
            AND table_name <> ALL($1::text[])
          ORDER BY table_name`,
        [[...PROFILE_TABLES_PRESERVED_ON_HISTORY_CLEAR]]
      );

      // Delete in dependency-tolerant passes. A table blocked by a foreign key
      // is retried after other patient-scoped child tables have been cleared.
      const remaining = new Set(tableResult.rows.map((row) => row.table_name));
      while (remaining.size > 0) {
        let progressed = false;
        for (const table of [...remaining]) {
          await client.query('SAVEPOINT clear_patient_table');
          try {
            const result = await client.query(
              `DELETE FROM ${quoteIdentifier(table)} WHERE patient_id = $1`,
              [patientId]
            );
            await client.query('RELEASE SAVEPOINT clear_patient_table');
            deletedByTable[table] = result.rowCount ?? 0;
            remaining.delete(table);
            progressed = true;
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT clear_patient_table');
            await client.query('RELEASE SAVEPOINT clear_patient_table');
            const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
            if (code !== '23503') throw error;
          }
        }
        if (!progressed) {
          throw new Error(`Patient history clear is blocked by related tables: ${[...remaining].join(', ')}`);
        }
      }

      const clearedCaseContext = clearInteractionFieldsFromCaseContext(
        patientResult.rows[0].case_context
      );
      await client.query(
        `UPDATE patients
            SET case_context = $2,
                care_stage = 'unknown',
                care_stage_since = NULL,
                onboarding_status = 'not_started',
                trust_level = 50,
                last_reconciliation_date = NULL,
                reconciliation_notes = NULL,
                last_status_update = NULL,
                updated_at = NOW()
          WHERE id = $1`,
        [patientId, clearedCaseContext]
      );

      await client.query('COMMIT');
      const deletedRows = Object.values(deletedByTable).reduce((sum, count) => sum + count, 0);
      logger.warn('Cleared dev patient history', {
        patientId,
        deletedRows,
        affectedTables: Object.entries(deletedByTable)
          .filter(([, count]) => count > 0)
          .map(([table, count]) => `${table}:${count}`),
      });
      return {
        deletedRows,
        deletedByTable,
        preservedTables: PROFILE_TABLES_PRESERVED_ON_HISTORY_CLEAR,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export const devPatientTestingRepository = new DevPatientTestingRepository();
