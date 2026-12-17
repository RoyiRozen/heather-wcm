import type { StreamingSession, Transcript } from '../schema';

type SnapshotRow = Record<string, unknown> & { id?: unknown };

export type ProtocolReviewCallResolution =
  | { state: 'pending' }
  | {
      state: 'no_contact';
      reason: 'voicemail' | 'no_answer' | 'busy' | 'no_patient_turn';
      transcript?: Transcript;
    }
  | { state: 'failed'; reason: 'failed' }
  | { state: 'conversation'; transcript: Transcript };

export interface ProtocolReviewRollbackTablePlan {
  deleteIds: string[];
  restoreRows: SnapshotRow[];
  reinsertRows: SnapshotRow[];
}

const TERMINAL_NO_CONTACT_STATUSES = new Map<string, 'voicemail' | 'no_answer' | 'busy'>([
  ['voicemail', 'voicemail'],
  ['no-answer', 'no_answer'],
  ['no_answer', 'no_answer'],
  ['busy', 'busy'],
]);

const EXPLICIT_PROTOCOL_ARTIFACT_TABLES = new Set([
  'streaming_sessions',
  'transcripts',
  'call_records',
  'call_recordings',
]);

function hasPatientTurn(transcript: Transcript): boolean {
  return Array.isArray(transcript.messages)
    ? transcript.messages.some(
        (message) =>
          message &&
          typeof message === 'object' &&
          'role' in message &&
          (message as { role?: unknown }).role === 'user'
      )
    : false;
}

function snapshotRows(snapshot: Record<string, unknown[]> | null | undefined, table: string): SnapshotRow[] {
  const rows = snapshot?.[table];
  return Array.isArray(rows)
    ? rows.filter((row): row is SnapshotRow => Boolean(row) && typeof row === 'object')
    : [];
}

function rowId(row: SnapshotRow): string | null {
  return typeof row.id === 'string' && row.id ? row.id : null;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right)
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Compare a live row against a snapshot of it, ignoring columns the snapshot
 * predates.
 *
 * Snapshots are stored as whole-row jsonb, so a migration that ADDS a column to
 * a snapshotted table makes every older snapshot compare unequal to its own row
 * forever. On 2026-07-31 migration 0066 added three columns to `escalations`,
 * and every protocol-review checkpoint captured before it became impossible to
 * redo: the escalation looked "changed by someone else" so it was preserved,
 * while its transcript was deleted as an explicit artifact, and the delete blew
 * up on escalations_transcript_id_transcripts_id_fk.
 *
 * Comparing over the snapshot's own key set is the right semantics regardless of
 * that incident: the question being asked is "has anything we recorded changed
 * since?", and a column that did not exist when the snapshot was taken cannot
 * have changed. A new column whose value is non-null is still a real difference
 * and is reported, since the key is absent from the snapshot only when the
 * column did not exist.
 */
function matchesSnapshot(currentRow: SnapshotRow, snapshotRow: SnapshotRow): boolean {
  const snapshotKeys = Object.keys(snapshotRow);
  const projected: Record<string, unknown> = {};
  for (const key of snapshotKeys) {
    projected[key] = (currentRow as Record<string, unknown>)[key];
  }

  if (canonicalJson(projected) !== canonicalJson(snapshotRow)) return false;

  // Columns added since the snapshot must still be empty. A value in one means
  // something wrote to this row after capture, which is a genuine change.
  for (const [key, value] of Object.entries(currentRow as Record<string, unknown>)) {
    if (snapshotKeys.includes(key)) continue;
    if (value !== null && value !== undefined) return false;
  }
  return true;
}

/**
 * Call artifacts (transcripts / streaming sessions) created after a
 * checkpoint's baseline but never attached to any protocol step.
 *
 * Redo used to infer ownership ONLY from step.session_id / step.transcript_id,
 * so a call launched from the Test Lab without attaching — or one whose attach
 * failed — was invisible to it. The transcript survived the rollback, and
 * because the live greeting gate asks only "does ANY prior voice transcript
 * exist for this patient" (resolveReturningCheckIn → hasTranscriptBefore), a
 * redone Day 0 still opened with "Hi, it's Heather again" instead of the full
 * first-call introduction. Observed with seven orphaned transcripts that no
 * step pointed at.
 *
 * The pre-snapshot defines "before this checkpoint", so anything in the current
 * snapshot but not in it belongs to a discarded attempt and must go too.
 * `attachedIds` are already handled by the caller and are skipped here.
 */
export function findUnattachedCallArtifacts(
  table: 'transcripts' | 'streaming_sessions',
  preSnapshot: Record<string, unknown[]> | null | undefined,
  currentSnapshot: Record<string, unknown[]>,
  attachedIds: Iterable<string> = []
): string[] {
  const rowIds = (rows: unknown[] | undefined): string[] =>
    (rows || [])
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string');

  const baseline = new Set(rowIds(preSnapshot?.[table]));
  const attached = new Set(attachedIds);
  return rowIds(currentSnapshot[table]).filter((id) => !baseline.has(id) && !attached.has(id));
}

/**
 * Build a three-way rollback plan: pre-attempt state, the state captured when
 * the protocol attempt completed, and current state. Rows created by the
 * attempt are removed, and rows changed by it are restored only when nobody
 * changed them again after completion. Later callback/ad-hoc rows therefore
 * survive. Call artifacts are stricter: only IDs explicitly attached to a
 * protocol step may be removed.
 */
export function buildProtocolReviewRollbackPlan(
  tables: readonly string[],
  preSnapshot: Record<string, unknown[]> | null | undefined,
  postSnapshot: Record<string, unknown[]> | null | undefined,
  currentSnapshot: Record<string, unknown[]>,
  explicitOwnedIds: Readonly<Record<string, Iterable<string>>> = {}
): Record<string, ProtocolReviewRollbackTablePlan> {
  const plan: Record<string, ProtocolReviewRollbackTablePlan> = {};

  for (const table of tables) {
    const preRows = snapshotRows(preSnapshot, table);
    const postRows = snapshotRows(postSnapshot, table);
    const currentRows = snapshotRows(currentSnapshot, table);
    const preById = new Map(preRows.flatMap((row) => {
      const id = rowId(row);
      return id ? [[id, row] as const] : [];
    }));
    const postById = new Map(postRows.flatMap((row) => {
      const id = rowId(row);
      return id ? [[id, row] as const] : [];
    }));
    const currentById = new Map(currentRows.flatMap((row) => {
      const id = rowId(row);
      return id ? [[id, row] as const] : [];
    }));
    const ownedIds = new Set(explicitOwnedIds[table] ?? []);
    const deleteIds = new Set<string>();
    const restoreRows: SnapshotRow[] = [];
    const reinsertRows: SnapshotRow[] = [];

    for (const id of ownedIds) {
      const preRow = preById.get(id);
      const postRow = postById.get(id);
      const currentRow = currentById.get(id);
      if (!preRow) {
        // Explicit call artifacts are linked directly by the prepared step and
        // remain owned even if recording/finalization changed them after the
        // post snapshot. Other derived rows require a matching captured value.
        if (
          currentRow &&
          (EXPLICIT_PROTOCOL_ARTIFACT_TABLES.has(table) ||
            !postRow ||
            matchesSnapshot(currentRow, postRow))
        ) {
          deleteIds.add(id);
        }
        continue;
      }
      if (
        postRow &&
        currentRow &&
        canonicalJson(preRow) !== canonicalJson(postRow) &&
        matchesSnapshot(currentRow, postRow)
      ) {
        restoreRows.push(preRow);
      }
      if (!postRow && !currentRow) reinsertRows.push(preRow);
    }

    plan[table] = {
      deleteIds: [...deleteIds],
      restoreRows,
      reinsertRows,
    };
  }

  return plan;
}

export function selectProtocolReviewTranscript(
  patientId: string,
  session: StreamingSession,
  transcripts: Transcript[],
  baselineTranscriptIds: Iterable<string>
): Transcript | undefined {
  if (session.patientId !== patientId || !session.endedAt || session.status !== 'completed') {
    return undefined;
  }

  const baselineIds = new Set(baselineTranscriptIds);
  const windowStart = session.startedAt.getTime() - 5_000;
  const windowEnd = session.endedAt.getTime() + 5_000;

  return transcripts
    .filter((transcript) => {
      const startedAt = transcript.startedAt?.getTime();
      return (
        transcript.patientId === patientId &&
        transcript.channel === 'voice' &&
        !baselineIds.has(transcript.id) &&
        startedAt !== undefined &&
        startedAt >= windowStart &&
        startedAt <= windowEnd
      );
    })
    .sort(
      (left, right) =>
        Math.abs(left.startedAt!.getTime() - session.startedAt.getTime()) -
        Math.abs(right.startedAt!.getTime() - session.startedAt.getTime())
    )[0];
}

export function resolveProtocolReviewCall(
  patientId: string,
  session: StreamingSession,
  transcripts: Transcript[],
  _baselineTranscriptIds: Iterable<string>
): ProtocolReviewCallResolution {
  if (session.patientId !== patientId || session.direction !== 'outbound') {
    return { state: 'failed', reason: 'failed' };
  }

  const terminalReason = TERMINAL_NO_CONTACT_STATUSES.get(session.status);
  if (terminalReason) return { state: 'no_contact', reason: terminalReason };
  if (['failed', 'canceled', 'cancelled'].includes(session.status)) {
    return { state: 'failed', reason: 'failed' };
  }
  if (session.status !== 'completed' || !session.endedAt) return { state: 'pending' };

  // Checkpoint provenance must be exact. Time-nearest selection can attach a
  // callback/ad-hoc transcript that happened near the prepared outbound leg.
  const transcript = session.transcriptId
    ? transcripts.find(
        (candidate) => candidate.id === session.transcriptId && candidate.patientId === patientId
      )
    : undefined;
  if (!transcript) return { state: 'no_contact', reason: 'no_patient_turn' };
  if (!hasPatientTurn(transcript)) {
    return { state: 'no_contact', reason: 'no_patient_turn', transcript };
  }
  return { state: 'conversation', transcript };
}
