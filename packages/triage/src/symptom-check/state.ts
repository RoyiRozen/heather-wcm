/**
 * Symptom check: the ONE writer of symptom_checks (migration 0121).
 * `ONE_WRITER_RULES` in scripts/__tests__/demo-dial-guard-coverage.test.ts
 * forbids the store's write methods anywhere else.
 *
 * Every function takes the store first and never throws for a lost race: it
 * returns { ok: false, code } (the caller re-reads, or gives that message
 * today's behaviour). Status edges are CHECK_EDGES (store.ts); every status or
 * content write is a compare-and-set on id, the expected statuses and the
 * row's version. Touch and the two claims never bump version (a live call
 * refreshes last_seen_at every 30 seconds and must not make the next answer's
 * write fail).
 *
 * A database refusal (the partial unique indexes: one open check per patient
 * and family, one asking check per patient) comes back as OPEN_EXISTS or
 * CONFLICT, never as a throw.
 *
 * Nothing here logs, reads the clock or reads the environment.
 */
import type { AnswerValue, SymptomChannel, SymptomFamily, SymptomLane, SymptomSetting, Tier } from './types';
import {
  CHECK_EDGES,
  OPEN_STATUSES,
  type CheckStatus,
  type NewSymptomCheckRow,
  type SymptomCheckRow,
  type SymptomCheckStore,
} from './store';

export type StateCode = 'NOT_FOUND' | 'CONFLICT' | 'OPEN_EXISTS' | 'BAD_EDGE';
export type StateResult<T> = { ok: true; value: T } | { ok: false; code: StateCode; current?: SymptomCheckRow | null };

/** The family column also takes 'floor' for a floor sign with no checked family (the voice observer's net). */
export type CheckFamily = SymptomFamily | 'floor';
export type UnresolvedReason = 'unanswered' | 'unfinished' | 'undeliverable';
export type CloseReason = 'superseded' | 'inactive' | 'patient_left' | 'wound_care' | 'expired';

const OPENING_WORDS_MAX = 160;

function ok<T>(value: T): StateResult<T> {
  return { ok: true, value };
}

function fail<T>(code: StateCode, current?: SymptomCheckRow | null): StateResult<T> {
  return { ok: false, code, current };
}

function allowedFrom(to: CheckStatus): CheckStatus[] {
  return (Object.keys(CHECK_EDGES) as CheckStatus[]).filter((from) => CHECK_EDGES[from].includes(to));
}

/** The statuses a write may start from: allowed by the edge matrix AND by this write. */
function from(to: CheckStatus, only: readonly CheckStatus[]): CheckStatus[] {
  const edges = allowedFrom(to);
  return only.filter((s) => edges.includes(s));
}

async function cas(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  statuses: readonly CheckStatus[],
  patch: Partial<NewSymptomCheckRow>
): Promise<StateResult<SymptomCheckRow>> {
  if (!statuses.includes(check.status as CheckStatus)) return fail('BAD_EDGE', check);
  let row: SymptomCheckRow | null;
  try {
    row = await store.updateSymptomCheckCas(check.id, { status: statuses, version: check.version }, patch);
  } catch {
    // A partial unique index refused it (another asking check for this patient).
    return fail('CONFLICT', await store.findSymptomCheckById(check.id).catch(() => null));
  }
  if (row) return ok(row);
  const current = await store.findSymptomCheckById(check.id).catch(() => null);
  return fail(current ? 'CONFLICT' : 'NOT_FOUND', current);
}

function capWords(words: string | null | undefined): string | null {
  if (!words) return null;
  const trimmed = words.trim();
  return trimmed.length > OPENING_WORDS_MAX ? trimmed.slice(0, OPENING_WORDS_MAX) : trimmed;
}

/** Only enums and numbers are ever stored as answers. */
function cleanAnswers(answers: Readonly<Record<string, AnswerValue>>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(answers)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string' && /^[a-z_]{1,24}$/.test(v)) out[k] = v;
  }
  return out;
}

// ─── Opening ─────────────────────────────────────────────────────────────────

export interface OpenCheckInput {
  patientId: string;
  organizationId: string | null;
  channel: SymptomChannel;
  conversationKey: string;
  transcriptId?: string | null;
  episodeKey: string;
  family: CheckFamily;
  lane: SymptomLane;
  setting: SymptomSetting;
  identityVerified: boolean;
  openingWords: string;
  configVersion: string;
  answers?: Readonly<Record<string, AnswerValue>>;
  now: Date;
}

/** A new asking check. OPEN_EXISTS (with the open check) when one is already open or asking. */
export async function openCheck(store: SymptomCheckStore, i: OpenCheckInput): Promise<StateResult<SymptomCheckRow>> {
  let row: SymptomCheckRow | null;
  try {
    row = await store.insertSymptomCheck({
      patientId: i.patientId,
      organizationId: i.organizationId,
      channel: i.channel,
      conversationKey: i.conversationKey,
      transcriptId: i.transcriptId ?? null,
      episodeKey: i.episodeKey,
      family: i.family,
      lane: i.lane,
      setting: i.setting,
      identityVerified: i.identityVerified,
      status: 'asking',
      answers: cleanAnswers(i.answers ?? {}),
      openingWords: capWords(i.openingWords),
      lastSeenAt: i.channel === 'sms' ? null : i.now,
      configVersion: i.configVersion,
      version: 1,
      createdAt: i.now,
      updatedAt: i.now,
    });
  } catch {
    row = null;
  }
  if (row) return ok(row);
  const open = await store.listOpenSymptomChecks(i.patientId).catch(() => [] as SymptomCheckRow[]);
  const existing = open.find((c) => c.family === i.family) ?? open.find((c) => c.status === 'asking') ?? null;
  return fail('OPEN_EXISTS', existing);
}

/** A check decided at once (a floor sign, or decide-before-you-ask): inserted already decided. */
export async function openDecidedCheck(
  store: SymptomCheckStore,
  i: OpenCheckInput & { decision: Tier; rule: string; escalateAfter: Date | null }
): Promise<StateResult<SymptomCheckRow>> {
  let row: SymptomCheckRow | null;
  try {
    row = await store.insertSymptomCheck({
      patientId: i.patientId,
      organizationId: i.organizationId,
      channel: i.channel,
      conversationKey: i.conversationKey,
      transcriptId: i.transcriptId ?? null,
      episodeKey: i.episodeKey,
      family: i.family,
      lane: i.lane,
      setting: i.setting,
      identityVerified: i.identityVerified,
      status: 'decided',
      decision: i.decision,
      rule: i.rule.slice(0, 64),
      decidedAt: i.now,
      escalateAfter: i.decision === 'green' ? null : i.escalateAfter,
      answers: cleanAnswers(i.answers ?? {}),
      openingWords: capWords(i.openingWords),
      configVersion: i.configVersion,
      version: 1,
      createdAt: i.now,
      updatedAt: i.now,
    });
  } catch {
    row = null;
  }
  return row ? ok(row) : fail('CONFLICT');
}

// ─── Advancing ───────────────────────────────────────────────────────────────

/** Answers from this turn (merged); `advanced` false counts a reply that did not answer the pending question. */
export async function recordAnswers(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { answers: Readonly<Record<string, AnswerValue>>; advanced: boolean; identityVerified?: boolean; transcriptId?: string | null; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  const status = check.status as CheckStatus;
  return cas(store, check, from(status, ['asking', 'unresolved']), {
    answers: { ...(check.answers ?? {}), ...cleanAnswers(i.answers) },
    unansweredReplies: i.advanced ? 0 : (check.unansweredReplies ?? 0) + 1,
    ...(i.identityVerified !== undefined ? { identityVerified: i.identityVerified } : {}),
    ...(i.transcriptId && !check.transcriptId ? { transcriptId: i.transcriptId } : {}),
    updatedAt: i.now,
  });
}

/**
 * The check asked a question (asking, or a late answer brings an unresolved
 * check back to asking). A re-ask does not count against the budget and does
 * not reset the answer timer (only an advance does).
 */
export async function recordQuestion(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { question: string; reask: boolean; answerDueAt: Date | null; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  const asked = check.asked ?? [];
  const reasked = check.reasked ?? [];
  return cas(store, check, from('asking', ['asking', 'unresolved']), {
    status: 'asking',
    pendingQuestion: i.question.slice(0, 40),
    asked: i.reask || asked.includes(i.question) ? asked : [...asked, i.question],
    reasked: i.reask && !reasked.includes(i.question) ? [...reasked, i.question] : reasked,
    questionsAsked: i.reask ? check.questionsAsked : check.questionsAsked + 1,
    reasks: i.reask ? check.reasks + 1 : check.reasks,
    ...(i.reask ? {} : { answerDueAt: i.answerDueAt }),
    unresolvedReason: null,
    updatedAt: i.now,
  });
}

/** Decided RED, YELLOW or GREEN (from asking, or a late answer on an unresolved check). */
export async function decideCheck(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { decision: Tier; rule: string; escalateAfter: Date | null; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  return cas(store, check, from('decided', ['asking', 'unresolved']), {
    status: 'decided',
    decision: i.decision,
    rule: i.rule.slice(0, 64),
    decidedAt: i.now,
    pendingQuestion: null,
    answerDueAt: null,
    escalateAfter: i.decision === 'green' ? null : i.escalateAfter,
    escalationClaimedAt: null,
    updatedAt: i.now,
  });
}

/** No answer in time, the call ended mid-check, or the first question could not be delivered. */
export async function markUnresolved(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { reason: UnresolvedReason; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  return cas(store, check, from('unresolved', ['asking']), {
    status: 'unresolved',
    unresolvedReason: i.reason,
    answerDueAt: null,
    // R2 P1-12: due for its escalation now, so a page that fails is retried by the sweep.
    escalateAfter: i.now,
    escalationClaimedAt: null,
    updatedAt: i.now,
  });
}

/** A mention of another family while this check asks: held until it decides. */
export async function holdMention(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { family: SymptomFamily; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  const held = check.held ?? [];
  if (held.some((h) => h.family === i.family)) return ok(check);
  return cas(store, check, from('asking', ['asking']), { held: [...held, { family: i.family, at: i.now.toISOString() }], updatedAt: i.now });
}

// ─── Escalations and observations ────────────────────────────────────────────

/** Link the escalation that carries this check, and record what it paged for. */
export async function linkEscalation(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { escalationId: string; level: 'emergency' | 'urgent'; pagedFor: string; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  const status = check.status as CheckStatus;
  const pagedFor = check.pagedFor ?? [];
  return cas(store, check, from(status, ['asking', 'unresolved', 'decided']), {
    escalationId: i.escalationId,
    // R2 P1-14: the level of the escalation this row now carries (kept at emergency only for the same row).
    escalationLevel: check.escalationId === i.escalationId && check.escalationLevel === 'emergency' ? 'emergency' : i.level,
    pagedFor: pagedFor.includes(i.pagedFor) ? pagedFor : [...pagedFor, i.pagedFor],
    escalationClaimedAt: null,
    updatedAt: i.now,
  });
}

/** GREEN: the clinical-concern observation the care team sees. */
export async function linkObservation(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { observationId: string; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  return cas(store, check, from('decided', ['decided']), { observationId: i.observationId, updatedAt: i.now });
}

export async function closeCheck(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { reason: CloseReason; now: Date }
): Promise<StateResult<SymptomCheckRow>> {
  return cas(store, check, from('closed', ['asking', 'unresolved', 'decided']), {
    status: 'closed',
    closeReason: i.reason,
    pendingQuestion: null,
    answerDueAt: null,
    updatedAt: i.now,
  });
}

// ─── Touch and claims (no version bump) ──────────────────────────────────────

/** A live call or web session is still asking this check. */
export async function touchSeen(store: SymptomCheckStore, check: SymptomCheckRow, now: Date): Promise<boolean> {
  if (check.status !== 'asking') return false;
  return Boolean(await store.touchSymptomCheckCas(check.id, { status: 'asking' }, now).catch(() => null));
}

/** Claim a decided row's escalation (the sweep and a restart never page twice). */
export async function claimEscalation(
  store: SymptomCheckStore,
  check: SymptomCheckRow,
  i: { now: Date; staleAfterMs: number }
): Promise<SymptomCheckRow | null> {
  if (check.escalationId) return null;
  return store.claimSymptomCheckEscalationCas(check.id, i.now, new Date(i.now.getTime() - i.staleAfterMs)).catch(() => null);
}

export async function releaseEscalationClaim(store: SymptomCheckStore, check: SymptomCheckRow): Promise<void> {
  await store.releaseSymptomCheckEscalationClaim(check.id).catch(() => undefined);
}

/** Claim the one unresolved text. */
export async function claimUnresolvedText(store: SymptomCheckStore, check: SymptomCheckRow, now: Date): Promise<boolean> {
  return Boolean(await store.claimSymptomCheckTextCas(check.id, now).catch(() => null));
}

export function isOpen(check: Pick<SymptomCheckRow, 'status'>): boolean {
  return OPEN_STATUSES.includes(check.status as CheckStatus);
}
