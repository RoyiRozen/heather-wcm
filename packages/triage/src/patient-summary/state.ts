/**
 * Patient summary: the ONE writer of patient_conversation_summaries (0124).
 * `ONE_WRITER_RULES` in scripts/__tests__/demo-dial-guard-coverage.test.ts
 * forbids the store's write methods anywhere else.
 *
 * Every function takes the store first and never throws for a lost race: it
 * returns { ok: false, code } and the caller re-reads or moves on. Every status
 * write is a compare-and-set on id, the statuses SUMMARY_EDGES allows into the
 * target, and the row's version. Delivery updates are monotonic and never bump
 * version.
 *
 * Nothing here logs, reads the clock or reads the environment.
 */
import {
  DELIVERY_FROM,
  SUMMARY_EDGES,
  SUPERSEDABLE_STATUSES,
  type NewPatientSummaryRow,
  type PatientSummaryRow,
  type PatientSummaryStore,
  type SummaryStatus,
} from './store';
import {
  PATIENT_SUMMARY_CONFIG_VERSION,
  type CheckCode,
  type CheckFinding,
  type DeliveryStatus,
  type DismissReason,
  type FailCode,
  type ModelSummary,
  type SkipReason,
  type SummaryChannel,
  type SummaryLane,
  type SummaryMode,
  type TodoTrackerItem,
} from './types';

export type StateCode = 'NOT_FOUND' | 'CONFLICT' | 'EXISTS' | 'BAD_EDGE';
export type StateResult<T> = { ok: true; value: T } | { ok: false; code: StateCode; current?: PatientSummaryRow | null };

const NOTE_MAX = 500;
const TEXT_MAX = 2000;

function ok<T>(value: T): StateResult<T> {
  return { ok: true, value };
}

function fail<T>(code: StateCode, current?: PatientSummaryRow | null): StateResult<T> {
  return { ok: false, code, current };
}

/** The statuses `to` may be entered from, limited to `only` when given. */
function into(to: SummaryStatus, only?: readonly SummaryStatus[]): SummaryStatus[] {
  const from = (Object.keys(SUMMARY_EDGES) as SummaryStatus[]).filter((s) => SUMMARY_EDGES[s].includes(to));
  return only ? from.filter((s) => only.includes(s)) : from;
}

async function cas(
  store: PatientSummaryStore,
  row: PatientSummaryRow,
  to: SummaryStatus,
  patch: Partial<NewPatientSummaryRow>,
  only?: readonly SummaryStatus[]
): Promise<StateResult<PatientSummaryRow>> {
  const statuses = into(to, only);
  if (!statuses.includes(row.status as SummaryStatus)) return fail('BAD_EDGE', row);
  const updated = await store.updatePatientSummaryCas(row.id, { status: statuses, version: row.version }, { ...patch, status: to });
  if (updated) return ok(updated);
  const current = await store.findPatientSummaryById(row.id).catch(() => null);
  return fail(current ? 'CONFLICT' : 'NOT_FOUND', current);
}

// ─── Enqueue ─────────────────────────────────────────────────────────────────

export interface EnqueueInput {
  patientId: string;
  organizationId: string | null;
  transcriptId: string;
  conversationKey: string | null;
  channel: SummaryChannel;
  conversationStartedAt: Date | null;
  conversationEndedAt: Date | null;
  eligibleAt: Date;
  testCall: boolean;
}

/** A queued row; EXISTS (with the row) when the transcript already has one. */
export async function enqueueSummary(store: PatientSummaryStore, i: EnqueueInput): Promise<StateResult<PatientSummaryRow>> {
  const row = await store.insertPatientSummary({
    patientId: i.patientId,
    organizationId: i.organizationId,
    transcriptId: i.transcriptId,
    conversationKey: i.conversationKey,
    channel: i.channel,
    conversationStartedAt: i.conversationStartedAt,
    conversationEndedAt: i.conversationEndedAt,
    eligibleAt: i.eligibleAt,
    testCall: i.testCall,
    status: 'queued',
    configVersion: PATIENT_SUMMARY_CONFIG_VERSION,
  });
  if (row) return ok(row);
  return fail('EXISTS', await store.findPatientSummaryByTranscriptId(i.transcriptId).catch(() => null));
}

// ─── Drafting ────────────────────────────────────────────────────────────────

/** queued, or drafting with a stale claim → drafting (attempts + 1). */
export function claimForDraft(store: PatientSummaryStore, row: PatientSummaryRow, now: Date): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'drafting', { claimedAt: now, attempts: (row.attempts ?? 0) + 1, updatedAt: now }, ['queued', 'drafting']);
}

export interface DraftResult {
  status: 'needs_review' | 'ready';
  lane: SummaryLane;
  language: string;
  mode: SummaryMode;
  draft: ModelSummary;
  draftText: string;
  codes: CheckCode[];
  findings: CheckFinding[];
  readingGrade: number | null;
  redFlag: boolean;
  todoItems: TodoTrackerItem[];
  model: string | null;
  promptVersion: string;
  copyVersion: string;
  expiresAt: Date;
  now: Date;
  /** What the items cite (turn text, fact text), kept with the draft for the reviewer. */
  evidence?: SummaryEvidence;
}

export interface SummaryEvidence {
  turns: Array<{ n: number; role: 'patient' | 'heather'; text: string }>;
  facts: Array<{ id: string; text: string }>;
  /** The patient's medicine names, so a reviewer's edit is checked for the lock screen too. */
  medicineNames?: string[];
}

export function finishDraft(store: PatientSummaryStore, row: PatientSummaryRow, d: DraftResult): Promise<StateResult<PatientSummaryRow>> {
  return cas(
    store,
    row,
    d.status,
    {
      lane: d.lane,
      language: d.language,
      mode: d.mode,
      draft: { ...d.draft, ...(d.evidence ? { evidence: d.evidence } : {}) } as unknown as Record<string, unknown>,
      draftText: d.draftText,
      checkCodes: [...d.codes],
      findings: d.findings as unknown as Array<Record<string, unknown>>,
      readingGrade: d.readingGrade,
      redFlag: d.redFlag,
      todoItems: d.todoItems.map((t) => ({ kind: t.kind, refs: [...t.refs] })),
      model: d.model,
      promptVersion: d.promptVersion,
      copyVersion: d.copyVersion,
      draftedAt: d.now,
      expiresAt: d.expiresAt,
      updatedAt: d.now,
    },
    ['drafting']
  );
}

/** Any status that may be skipped. */
export function skipSummary(
  store: PatientSummaryStore,
  row: PatientSummaryRow,
  reason: SkipReason,
  now: Date,
  extra: Partial<Pick<NewPatientSummaryRow, 'lane' | 'language'>> = {}
): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'skipped', { skipReason: reason, updatedAt: now, ...extra });
}

export function failDraft(store: PatientSummaryStore, row: PatientSummaryRow, code: FailCode, now: Date): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'failed', { failCode: code, updatedAt: now }, ['drafting']);
}

/** A newer conversation's summary replaces this unsent one. */
export function supersede(
  store: PatientSummaryStore,
  row: PatientSummaryRow,
  byId: string,
  now: Date
): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'superseded', { supersededById: byId, updatedAt: now }, SUPERSEDABLE_STATUSES);
}

// ─── Review ──────────────────────────────────────────────────────────────────

export interface ApproveInput {
  reviewedByUserId: string | null;
  /** The text to send: the draft as is, or the reviewer's edit. */
  finalText: string;
  edited: boolean;
  note?: string | null;
  now: Date;
  /** A person approved it: it may wait for the send window this long from now. */
  expiresAt?: Date;
}

export function approveSummary(store: PatientSummaryStore, row: PatientSummaryRow, a: ApproveInput): Promise<StateResult<PatientSummaryRow>> {
  return cas(
    store,
    row,
    'approved',
    {
      reviewerAction: a.edited ? 'edited' : 'approved',
      reviewedByUserId: a.reviewedByUserId,
      reviewedAt: a.now,
      reviewerNote: a.note ? a.note.trim().slice(0, NOTE_MAX) : null,
      finalText: a.finalText.slice(0, TEXT_MAX),
      ...(a.expiresAt ? { expiresAt: a.expiresAt } : {}),
      updatedAt: a.now,
    },
    ['needs_review']
  );
}

export interface DismissInput {
  reviewedByUserId: string | null;
  reason: DismissReason;
  note?: string | null;
  now: Date;
}

export function dismissSummary(store: PatientSummaryStore, row: PatientSummaryRow, d: DismissInput): Promise<StateResult<PatientSummaryRow>> {
  return cas(
    store,
    row,
    'dismissed',
    {
      reviewerAction: 'dismissed',
      reviewerReason: d.reason,
      reviewerNote: d.note ? d.note.trim().slice(0, NOTE_MAX) : null,
      reviewedByUserId: d.reviewedByUserId,
      reviewedAt: d.now,
      updatedAt: d.now,
    },
    ['needs_review']
  );
}

export function expireSummary(store: PatientSummaryStore, row: PatientSummaryRow, now: Date): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'expired', { updatedAt: now });
}

// ─── Sending ─────────────────────────────────────────────────────────────────

/** ready or approved → sending. Only the claimant sends. */
export function claimForSend(store: PatientSummaryStore, row: PatientSummaryRow, now: Date): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'sending', { sendClaimedAt: now, updatedAt: now }, ['ready', 'approved']);
}

export interface SentInput {
  messageId: string | null;
  twilioSid: string | null;
  deliveryStatus: DeliveryStatus;
  /** The exact text sent (the draft in auto mode). */
  finalText: string;
  now: Date;
}

export function markSent(store: PatientSummaryStore, row: PatientSummaryRow, s: SentInput): Promise<StateResult<PatientSummaryRow>> {
  return cas(
    store,
    row,
    'sent',
    {
      sentAt: s.now,
      messageId: s.messageId,
      twilioSid: s.twilioSid,
      deliveryStatus: s.deliveryStatus,
      deliveryUpdatedAt: s.now,
      finalText: s.finalText.slice(0, TEXT_MAX),
      updatedAt: s.now,
    },
    ['sending']
  );
}

export function markSendFailed(store: PatientSummaryStore, row: PatientSummaryRow, code: FailCode, now: Date): Promise<StateResult<PatientSummaryRow>> {
  return cas(store, row, 'send_failed', { failCode: code, updatedAt: now }, ['sending']);
}

/** Twilio's delivery callback. Forward-only; an unknown SID is NOT_FOUND. */
export async function recordDelivery(
  store: PatientSummaryStore,
  twilioSid: string,
  to: DeliveryStatus,
  now: Date
): Promise<StateResult<PatientSummaryRow>> {
  const row = await store.setPatientSummaryDeliveryCas(twilioSid, DELIVERY_FROM[to], to, now);
  return row ? ok(row) : fail('NOT_FOUND');
}

/** Twilio MessageStatus → our delivery status (null = ignore). */
export function deliveryStatusFromTwilio(status: string | null | undefined): DeliveryStatus | null {
  switch ((status ?? '').trim().toLowerCase()) {
    case 'accepted':
    case 'scheduled':
    case 'queued':
    case 'sending':
      return 'queued';
    case 'sent':
      return 'sent';
    case 'delivered':
    case 'read':
      return 'delivered';
    case 'undelivered':
      return 'undelivered';
    case 'failed':
    case 'canceled':
      return 'failed';
    default:
      return null;
  }
}
