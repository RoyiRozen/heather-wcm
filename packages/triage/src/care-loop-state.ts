/**
 * Care loop state machine (close the loop, FEATURE_CARE_LOOPS).
 *
 * THE ONE WRITER. `care_loops.status` — and the loop's `details`, `attempts`,
 * `closure`, `patient_asks` and `reopen_count` — are written only here, through
 * the functions below (allowed-edge matrix + compare-and-set on `version`).
 * Nothing else may call careLoopRepository.setStatusCas / patchDetailsCas /
 * appendAttempt / incrementPatientAsks; a grep test in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 *   open ─────────┬─► working ◄──────────────┐
 *     │           │     │  ▲                  │ (reopen: EHR shows a no-show,
 *     │           ▼     ▼  │                  │  stronger evidence contradicts)
 *     ├─► waiting_external ┘                  │
 *     ├─► closed_verified ◄── closed_reported ┤
 *     ├─► closed_reported ────────────────────┘
 *     ├─► handed_off ─► working | closed_verified | waived | cancelled
 *     └─► waived | cancelled                  (terminal)
 *
 * Edge rules (plan §5.3):
 * - closed_verified needs closure.verifiedBy in ehr | payer | third_party_call |
 *   care_team | teach_back (and allowed for the kind) + a templated evidence key.
 * - closed_reported needs verifiedBy = patient_report.
 * - handed_off needs an EXCEPTION_REASONS reason and the heather_actions handoff
 *   row id; without it the loop stays put and the worker retries next pass.
 * - waived needs a care-team actor and a note.
 * - every reopen (closed_* → working) increments reopen_count.
 * A lost race returns { ok: false, reason: 'stale' } — never a throw.
 */
import { createLogger } from '../../common/src/logger';
/**
 * TYPE-ONLY at module scope; the repository is loaded lazily inside the writer
 * so pure consumers (the ladder, the simulation) can import the edge matrix
 * without a DATABASE_URL.
 */
import type { careLoopRepository } from '../../storage/src/repositories/care-loop-repository';
import type { CareLoop, CareLoopAttempt, CareLoopClosure, CareLoopStatus, CareLoopVerifiedBy } from '../../storage/src/schema';
import { CARE_LOOP_KIND_SPECS, VERIFIED_SOURCES } from './care-loop-kinds';
import { mergeLoopDetails, validateLoopDetails, type PatientLoopUpdate } from './care-loop-details';
import { isExceptionReason } from './exceptions';

const logger = createLogger('care-loop-state');

async function repo(): Promise<typeof careLoopRepository> {
  const module = await import('../../storage/src/repositories/care-loop-repository');
  return module.careLoopRepository;
}

export const CARE_LOOP_EDGES: Record<CareLoopStatus, CareLoopStatus[]> = {
  open: ['working', 'waiting_external', 'closed_verified', 'closed_reported', 'handed_off', 'waived', 'cancelled'],
  working: ['waiting_external', 'closed_verified', 'closed_reported', 'handed_off', 'waived', 'cancelled'],
  waiting_external: ['working', 'closed_verified', 'closed_reported', 'handed_off', 'waived', 'cancelled'],
  handed_off: ['working', 'closed_verified', 'waived', 'cancelled'],
  closed_reported: ['closed_verified', 'working'],
  closed_verified: ['working'],
  waived: [],
  cancelled: [],
};

export const WORKABLE_STATUSES: readonly CareLoopStatus[] = ['open', 'working', 'waiting_external'];
export const CLOSED_STATUSES: readonly CareLoopStatus[] = ['closed_verified', 'closed_reported'];
export const TERMINAL_STATUSES: readonly CareLoopStatus[] = ['waived', 'cancelled'];

export function canTransitionLoop(from: CareLoopStatus, to: CareLoopStatus): boolean {
  return CARE_LOOP_EDGES[from].includes(to);
}

export type LoopActor = { type: 'heather' | 'system' | 'care_team' | 'patient'; userId?: string | null };

const EVIDENCE_KEY = /^[a-z0-9_.:-]{1,80}$/;
const MAX_EVIDENCE_ENTRIES = 25;

export type TransitionLoopResult =
  | { ok: true; loop: CareLoop }
  | { ok: false; reason: 'not_found' | 'illegal_edge' | 'stale' | 'invalid'; detail?: string };

/** Pure: the §5.3 edge rules beyond the matrix. Returns an error string or null. */
export function checkEdgeRules(
  loop: Pick<CareLoop, 'kind' | 'status'>,
  to: CareLoopStatus,
  input: { closure?: CareLoopClosure | null; handoffActionId?: string | null; reason?: string | null; note?: string | null; actor: LoopActor }
): string | null {
  const spec = CARE_LOOP_KIND_SPECS[loop.kind];
  if (to === 'closed_verified') {
    const by = input.closure?.verifiedBy;
    if (!by || !VERIFIED_SOURCES.includes(by)) return 'closed_verified needs verifiedBy ehr|payer|third_party_call|care_team|teach_back';
    if (!spec.allowedVerifiedBy.includes(by)) return `${loop.kind} cannot be verified by ${by}`;
    if (!input.closure?.evidenceKey || !EVIDENCE_KEY.test(input.closure.evidenceKey)) return 'closed_verified needs a templated evidence key';
    if (loop.status === 'handed_off' && by !== 'care_team') return 'only the care team closes a handed-off loop';
  }
  if (to === 'closed_reported') {
    if (input.closure?.verifiedBy !== 'patient_report') return 'closed_reported needs verifiedBy patient_report';
    if (!spec.allowedVerifiedBy.includes('patient_report')) return `${loop.kind} cannot close on the patient's report`;
    if (!input.closure.evidenceKey || !EVIDENCE_KEY.test(input.closure.evidenceKey)) return 'closed_reported needs a templated evidence key';
  }
  if (to === 'handed_off') {
    if (!isExceptionReason(input.reason)) return 'handed_off needs a reason from EXCEPTION_REASONS';
    if (!input.handoffActionId) return 'handed_off needs the heather_actions handoff row id';
  }
  if (to === 'waived') {
    if (input.actor.type !== 'care_team') return 'only the care team may waive a loop';
    if (!input.note || !input.note.trim()) return 'waiving needs a note';
  }
  return null;
}

/**
 * "Stop all outreach" for one patient (0123, apps/api/src/lib/patient-outreach-stop.ts):
 * every loop Heather is still working (open, working, waiting_external) is
 * cancelled, which is terminal. A handed_off loop is the care team's: it stays
 * in their queue (heather-activity lists a handoff only while its loop is
 * handed_off) and the worker never acts on it. Each goes through
 * transitionLoopState (compare-and-set); a lost race is skipped, not retried,
 * because the worker's due list also skips stopped patients. Returns the
 * loops cancelled.
 */
export async function cancelLoopsForOutreachStop(input: {
  patientId: string;
  actor: LoopActor;
  at?: Date;
}): Promise<number> {
  const repository = await repo();
  const at = input.at ?? new Date();
  let cancelled = 0;
  for (const loop of await repository.listByPatient(input.patientId)) {
    if (!WORKABLE_STATUSES.includes(loop.status)) continue;
    const result = await transitionLoopState({
      loopId: loop.id,
      from: loop.status,
      to: 'cancelled',
      expectedVersion: loop.version,
      actor: input.actor,
      at,
    });
    if (result.ok) cancelled += 1;
  }
  if (cancelled > 0) {
    logger.info('Care loops cancelled by an outreach stop', {
      callflowEvent: 'care_loop.outreach_stopped',
      patientId: input.patientId,
      cancelled,
    });
  }
  return cancelled;
}

/** The single compare-and-set writer of `care_loops.status`. */
export async function transitionLoopState(input: {
  loopId: string;
  from: CareLoopStatus;
  to: CareLoopStatus;
  expectedVersion: number;
  actor: LoopActor;
  closure?: CareLoopClosure | null;
  handoffActionId?: string | null;
  reason?: string | null;
  note?: string | null;
  nextCheckAt?: Date | null;
  at?: Date;
}): Promise<TransitionLoopResult> {
  const repository = await repo();
  const row = await repository.getById(input.loopId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.status !== input.from || row.version !== input.expectedVersion) return { ok: false, reason: 'stale' };
  if (!canTransitionLoop(row.status, input.to)) {
    logger.warn('Rejected care loop transition', { loopId: row.id, from: row.status, to: input.to });
    return { ok: false, reason: 'illegal_edge' };
  }
  const ruleError = checkEdgeRules(row, input.to, input);
  if (ruleError) {
    logger.warn('Care loop transition failed an edge rule', { loopId: row.id, from: row.status, to: input.to, rule: ruleError });
    return { ok: false, reason: 'invalid', detail: ruleError };
  }

  const at = input.at ?? new Date();
  const reopening = input.to === 'working' && CLOSED_STATUSES.includes(row.status);
  const closing = CLOSED_STATUSES.includes(input.to) || TERMINAL_STATUSES.includes(input.to);
  let details: Record<string, unknown> | undefined;
  if (input.to === 'handed_off') details = mergeLoopDetails(row.details, { handoffReason: input.reason ?? undefined });
  if (input.to === 'waived' && input.note) details = mergeLoopDetails(row.details, { careTeamNote: input.note.trim().slice(0, 1000) });
  if (details) {
    const valid = validateLoopDetails(row.kind, details);
    if (!valid.ok) return { ok: false, reason: 'invalid', detail: valid.issues.join('; ') };
  }

  const updated = await repository.setStatusCas(row.id, {
    expectedStatus: row.status,
    expectedVersion: row.version,
    to: input.to,
    at,
    closure: CLOSED_STATUSES.includes(input.to) ? { ...input.closure!, at: input.closure?.at ?? at.toISOString() } : reopening ? null : undefined,
    handoffActionId: input.to === 'handed_off' ? input.handoffActionId : undefined,
    incrementReopen: reopening,
    owner: input.to === 'handed_off' ? 'care_team' : input.to === 'working' ? 'heather' : undefined,
    nextCheckAt: closing || input.to === 'handed_off' ? null : input.nextCheckAt !== undefined ? input.nextCheckAt : input.to === 'working' ? at : undefined,
    closedAt: closing ? at : reopening ? null : undefined,
    details,
  });
  if (!updated) return { ok: false, reason: 'stale' };

  logger.info('Care loop transitioned', {
    callflowEvent: 'care_loop.transition',
    loopId: updated.id,
    patientId: updated.patientId,
    kind: updated.kind,
    from: row.status,
    to: input.to,
    actor: input.actor.type,
  });
  return { ok: true, loop: updated };
}

export type UpdateDetailsResult = { ok: true; loop: CareLoop } | { ok: false; reason: 'not_found' | 'stale' | 'invalid'; detail?: string };

/** CAS merge into `details`, validated per kind. Omit expectedVersion to read-then-write once (retries one lost race). */
export async function updateLoopDetails(input: {
  loopId: string;
  patch: Record<string, unknown>;
  expectedVersion?: number;
  at?: Date;
}): Promise<UpdateDetailsResult> {
  const repository = await repo();
  const attempts = input.expectedVersion === undefined ? 2 : 1;
  for (let i = 0; i < attempts; i++) {
    const row = await repository.getById(input.loopId);
    if (!row) return { ok: false, reason: 'not_found' };
    const expected = input.expectedVersion ?? row.version;
    if (row.version !== expected) return { ok: false, reason: 'stale' };
    const merged = mergeLoopDetails(row.details, input.patch);
    const valid = validateLoopDetails(row.kind, merged);
    if (!valid.ok) return { ok: false, reason: 'invalid', detail: valid.issues.join('; ') };
    const updated = await repository.patchDetailsCas(row.id, expected, valid.details, input.at ?? new Date());
    if (updated) return { ok: true, loop: updated };
  }
  return { ok: false, reason: 'stale' };
}

/** Append one rung attempt (additive, race-free) and optionally move next_check_at. */
export async function recordLoopAttempt(input: {
  loopId: string;
  rung: string;
  outcome: string;
  note?: string;
  nextCheckAt?: Date | null;
  coordinatorRequestId?: string | null;
  at?: Date;
}): Promise<CareLoop | null> {
  const repository = await repo();
  const at = input.at ?? new Date();
  const attempt: CareLoopAttempt = {
    at: at.toISOString(),
    rung: input.rung.slice(0, 60),
    outcome: input.outcome.slice(0, 60),
    ...(input.note ? { note: input.note.slice(0, 120) } : {}),
  };
  return repository.appendAttempt(input.loopId, attempt, {
    at,
    nextCheckAt: input.nextCheckAt,
    coordinatorRequestId: input.coordinatorRequestId,
  });
}

/** Count one "we needed the patient to DO something" ask — only for kinds that count asks. */
export async function recordPatientAsk(input: { loopId: string; at?: Date }): Promise<{ counted: boolean }> {
  const repository = await repo();
  const row = await repository.getById(input.loopId);
  if (!row || !CARE_LOOP_KIND_SPECS[row.kind].countsPatientAsks) return { counted: false };
  const updated = await repository.incrementPatientAsks(row.id, input.at ?? new Date());
  return { counted: Boolean(updated) };
}

export interface LoopEvidence {
  source: CareLoopVerifiedBy;
  /** Template key, e.g. `pharmacy_confirmed_pickup`, `eligibility_active`. */
  key: string;
  /** True when the caller's ladder says this evidence closes the loop. */
  closes: boolean;
  at?: Date;
  refType?: string;
  refId?: string;
  testMode?: boolean;
  mock?: boolean;
  /** For patient_report: what the patient said happened. */
  update?: PatientLoopUpdate;
  channel?: 'voice' | 'sms' | 'web';
  actor?: LoopActor;
}

export type ApplyEvidenceResult =
  | { ok: true; loop: CareLoop; transitioned: CareLoopStatus | null; note?: string }
  | { ok: false; reason: 'not_found' | 'terminal' | 'stale' | 'invalid'; detail?: string };

/** Pure: which status (if any) a piece of evidence moves a loop to. */
export function evidenceTarget(loop: Pick<CareLoop, 'kind' | 'status'>, evidence: Pick<LoopEvidence, 'source' | 'closes'>): CareLoopStatus | null {
  if (!evidence.closes) return null;
  const spec = CARE_LOOP_KIND_SPECS[loop.kind];
  if (!spec.allowedVerifiedBy.includes(evidence.source)) return null;
  if (evidence.source === 'patient_report') {
    return WORKABLE_STATUSES.includes(loop.status) ? 'closed_reported' : null;
  }
  if (WORKABLE_STATUSES.includes(loop.status) || loop.status === 'closed_reported') return 'closed_verified';
  if (loop.status === 'handed_off' && evidence.source === 'care_team') return 'closed_verified';
  return null;
}

/**
 * Record a piece of evidence on a loop, and close it when the evidence is
 * allowed and the caller's ladder says it closes. The patient's word on an
 * open loop is recorded without closing unless `closes`; stronger evidence
 * upgrades closed_reported to closed_verified. One CAS write; one retry on a
 * lost race.
 */
export async function applyLoopEvidence(input: { loopId: string; evidence: LoopEvidence }): Promise<ApplyEvidenceResult> {
  const repository = await repo();
  const ev = input.evidence;
  if (!EVIDENCE_KEY.test(ev.key)) return { ok: false, reason: 'invalid', detail: 'evidence key must be a template key' };
  const at = ev.at ?? new Date();

  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await repository.getById(input.loopId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (TERMINAL_STATUSES.includes(row.status)) return { ok: false, reason: 'terminal' };

    const evidenceEntry = {
      source: ev.source,
      key: ev.key,
      at: at.toISOString(),
      ...(ev.refType ? { refType: ev.refType } : {}),
      ...(ev.refId ? { refId: ev.refId } : {}),
      ...(ev.testMode ? { testMode: true } : {}),
      ...(ev.mock ? { mock: true } : {}),
    };
    const prior = Array.isArray(row.details.evidence) ? (row.details.evidence as unknown[]) : [];
    const patch: Record<string, unknown> = { evidence: [...prior, evidenceEntry].slice(-MAX_EVIDENCE_ENTRIES) };
    if (ev.source === 'patient_report' && ev.update) {
      const reports = Array.isArray(row.details.patientReports) ? (row.details.patientReports as unknown[]) : [];
      patch.patientReports = [...reports, { update: ev.update, at: at.toISOString(), ...(ev.channel ? { channel: ev.channel } : {}) }].slice(-MAX_EVIDENCE_ENTRIES);
    }
    const openAsk = row.details.ask as { answeredAt?: string } | null | undefined;
    if (ev.source === 'patient_report' && openAsk && !openAsk.answeredAt) patch.ask = { ...openAsk, answeredAt: at.toISOString() };
    const merged = mergeLoopDetails(row.details, patch);
    const valid = validateLoopDetails(row.kind, merged);
    if (!valid.ok) return { ok: false, reason: 'invalid', detail: valid.issues.join('; ') };

    const target = evidenceTarget(row, ev);
    if (target) {
      const closure: CareLoopClosure = { verifiedBy: ev.source, evidenceKey: ev.key, at: at.toISOString(), refType: ev.refType ?? null, refId: ev.refId ?? null };
      const actor = ev.actor ?? { type: ev.source === 'care_team' ? 'care_team' : ev.source === 'patient_report' ? 'patient' : 'heather' };
      const ruleError = checkEdgeRules(row, target, { closure, actor });
      if (ruleError) return { ok: false, reason: 'invalid', detail: ruleError };
      const updated = await repository.setStatusCas(row.id, {
        expectedStatus: row.status,
        expectedVersion: row.version,
        to: target,
        at,
        closure,
        nextCheckAt: null,
        closedAt: at,
        details: valid.details,
      });
      if (!updated) continue;
      logger.info('Care loop closed on evidence', {
        callflowEvent: 'care_loop.evidence_close',
        loopId: updated.id,
        patientId: updated.patientId,
        kind: updated.kind,
        from: row.status,
        to: target,
        source: ev.source,
      });
      return { ok: true, loop: updated, transitioned: target };
    }

    const updated = await repository.patchDetailsCas(row.id, row.version, valid.details, at);
    if (!updated) continue;
    const note = ev.closes && !CARE_LOOP_KIND_SPECS[row.kind].allowedVerifiedBy.includes(ev.source) ? 'source_not_allowed_for_kind' : undefined;
    return { ok: true, loop: updated, transitioned: null, ...(note ? { note } : {}) };
  }
  return { ok: false, reason: 'stale' };
}

export interface CreateLoopInput {
  patientId: string;
  organizationId: string;
  ehrEncounterId?: string | null;
  episodeKey: string;
  specKey: string;
  kind: CareLoop['kind'];
  titleKey: string;
  titleParams?: Record<string, string>;
  dueBy?: Date | null;
  nextCheckAt: Date;
  source: CareLoop['source'];
  externalRef?: { resourceType: string; id: string } | null;
  followupRequirementId?: string | null;
  medicationId?: string | null;
  dependsOnLoopId?: string | null;
  details?: Record<string, unknown>;
}

export type CreateLoopResult = { ok: true; loop: CareLoop; created: boolean } | { ok: false; reason: 'invalid'; detail: string };

/**
 * Create a loop (status `open`) — idempotent on (episodeKey, specKey), so
 * re-ingesting a discharge or re-spawning a referral loop never duplicates.
 * The only way a care loop comes into existence.
 */
export async function createLoopFromSpec(input: CreateLoopInput): Promise<CreateLoopResult> {
  const details = validateLoopDetails(input.kind, input.details ?? {});
  if (!details.ok) return { ok: false, reason: 'invalid', detail: details.issues.join('; ') };
  const repository = await repo();
  const { row, created } = await repository.createLoop({
    patientId: input.patientId,
    organizationId: input.organizationId,
    ehrEncounterId: input.ehrEncounterId ?? null,
    episodeKey: input.episodeKey,
    specKey: input.specKey,
    kind: input.kind,
    titleKey: input.titleKey,
    titleParams: input.titleParams ?? {},
    status: 'open',
    owner: 'heather',
    dueBy: input.dueBy ?? null,
    nextCheckAt: input.nextCheckAt,
    source: input.source,
    externalRef: input.externalRef ?? null,
    followupRequirementId: input.followupRequirementId ?? null,
    medicationId: input.medicationId ?? null,
    dependsOnLoopId: input.dependsOnLoopId ?? null,
    details: details.details,
  });
  if (created) {
    logger.info('Care loop created', {
      callflowEvent: 'care_loop.created',
      loopId: row.id,
      patientId: row.patientId,
      kind: row.kind,
      specKey: row.specKey,
    });
  }
  return { ok: true, loop: row, created };
}
