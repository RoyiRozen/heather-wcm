/**
 * Patient summary worker (FEATURE_PATIENT_SUMMARY). Rides the every-minute
 * pass (the /api/cron/protocol-executor route and the in-process interval in
 * server.ts); no new cron. Every step is a compare-and-set claim through
 * state.ts, so the two passes never draft or send twice.
 *
 *   enqueuePatientSummary   call end (realtime.ts, reached calls only): one
 *                           queued row, eligible after the voice delay
 *   processDuePatientSummaries
 *     1. expire drafts past their expiry (a stale summary is worse than none)
 *     2. sending rows whose sender died → send_failed:interrupted (never re-sent)
 *     3. draft due rows: eligibility → model → checks → needs_review | ready,
 *        then supersede this patient's older unsent drafts
 *     4. send ready / approved rows (send.ts)
 *
 * Flag off = no I/O at all. Never throws. Logs ids, codes and counts only.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { PATIENT_SUMMARY_COPY_VERSION } from '../../../../../packages/triage/src/patient-summary/copy';
import { citedEvidence, draftPatientSummary, draftStatusFor, todoTrackerItems } from '../../../../../packages/triage/src/patient-summary/draft';
import { SKIPPED_CALL_VARIANTS, draftSkipReason } from '../../../../../packages/triage/src/patient-summary/eligibility';
import {
  STALE_DRAFT_CLAIM_MS,
  STALE_SEND_CLAIM_MS,
  isPatientSummaryEnabled,
  reviewTtlMs,
  summaryOrgSlugs,
  voiceDelayMs,
} from '../../../../../packages/triage/src/patient-summary/settings';
import {
  claimForDraft,
  enqueueSummary,
  expireSummary,
  failDraft,
  finishDraft,
  markSendFailed,
  skipSummary,
  supersede,
} from '../../../../../packages/triage/src/patient-summary/state';
import type { PatientSummaryRow } from '../../../../../packages/triage/src/patient-summary/store';
import { PATIENT_SUMMARY_PROMPT_VERSION } from '../../../../../packages/triage/src/patient-summary/types';
import { buildSummaryInputs } from './inputs';
import { realPatientSummaryPorts, type PatientSummaryPorts } from './ports';
import { sendPatientSummary } from './send';

const logger = createLogger('patient-summary');

export interface EnqueuePatientSummaryInput {
  transcriptId: string | null | undefined;
  patientId: string | null | undefined;
  channel: 'voice';
  /** The streaming session id (voice). */
  sessionId?: string | null;
  /** The TwiML stream's callVariant; in-ED and wound-care calls are recorded skipped (lane). */
  callVariant?: string | null;
  endedAt?: Date | null;
}

/**
 * Queue a summary for a reached call. Flag first (off = nothing, no I/O); then
 * the org list (a patient outside it gets no row). A staff test conversation
 * (the transcript has createdByUserId) is queued as a test call.
 */
export async function enqueuePatientSummary(
  input: EnqueuePatientSummaryInput,
  deps: { ports?: PatientSummaryPorts; findTranscriptCreator?: (id: string) => Promise<{ createdByUserId: string | null; startedAt: Date } | null> } = {}
): Promise<'disabled' | 'queued' | 'exists' | 'not_eligible' | 'error'> {
  if (!isPatientSummaryEnabled()) return 'disabled';
  if (!input.transcriptId || !input.patientId) return 'not_eligible';
  try {
    const ports = deps.ports ?? realPatientSummaryPorts();
    const patient = await ports.findPatient(input.patientId);
    if (!patient?.organizationId) return 'not_eligible';
    const slug = await ports.orgSlug(patient.organizationId);
    if (!slug || !summaryOrgSlugs().has(slug.trim().toLowerCase())) return 'not_eligible';

    const findTranscript =
      deps.findTranscriptCreator ??
      (async (id: string) => {
        const { transcriptRepository } = await import('../../../../../packages/storage/src/repositories/transcript-repository');
        const t = await transcriptRepository.findById(id);
        return t ? { createdByUserId: t.createdByUserId ?? null, startedAt: new Date(t.startedAt) } : null;
      });
    const transcript = await findTranscript(input.transcriptId);
    if (!transcript) return 'not_eligible';

    const now = ports.now();
    const result = await enqueueSummary(ports.store, {
      patientId: patient.id,
      organizationId: patient.organizationId,
      transcriptId: input.transcriptId,
      conversationKey: input.sessionId ?? null,
      channel: input.channel,
      conversationStartedAt: transcript.startedAt,
      conversationEndedAt: input.endedAt ?? now,
      eligibleAt: new Date(now.getTime() + voiceDelayMs()),
      testCall: !!transcript.createdByUserId,
    });
    if (result.ok && input.callVariant && SKIPPED_CALL_VARIANTS.includes(input.callVariant.trim().toLowerCase())) {
      await skipSummary(ports.store, result.value, 'lane', now);
      logger.info('Patient summary skipped at call end', { callflowEvent: 'patient_summary.skipped', summaryId: result.value.id, reason: 'lane' });
      return 'not_eligible';
    }
    logger.info('Patient summary queued', {
      callflowEvent: 'patient_summary.queued',
      patientId: patient.id,
      transcriptId: input.transcriptId,
      ok: result.ok,
    });
    return result.ok ? 'queued' : 'exists';
  } catch (error) {
    logger.error('Patient summary enqueue failed', error as Error, { callflowEvent: 'patient_summary.enqueue_error', transcriptId: input.transcriptId });
    return 'error';
  }
}

export interface PatientSummaryPassResult {
  disabled: boolean;
  expired: number;
  interrupted: number;
  drafted: number;
  skipped: number;
  failed: number;
  sent: number;
}

/** Draft one claimed row. Returns what happened. Never throws. */
export async function draftOne(ports: PatientSummaryPorts, row: PatientSummaryRow): Promise<'drafted' | 'skipped' | 'failed' | 'superseded'> {
  const now = ports.now();
  try {
    // A newer conversation for this patient already has a DRAFTED summary: this
    // one is replaced. A newer one still queued does not count (it may turn out
    // too short to summarize, and then this one should stand).
    const recent = await ports.store.listPatientSummariesForPatient(row.patientId, 10);
    const newer = recent.find(
      (r) =>
        r.id !== row.id &&
        r.createdAt.getTime() > row.createdAt.getTime() &&
        ['needs_review', 'ready', 'approved', 'sending', 'sent'].includes(r.status)
    );
    if (newer) {
      const s = await supersede(ports.store, row, newer.id, now);
      return s.ok ? 'superseded' : 'failed';
    }

    const raw = await ports.loadRaw(row);
    if (!raw) {
      await skipSummary(ports.store, row, 'transcript_missing', now);
      return 'skipped';
    }
    const { inputs, eligibility } = buildSummaryInputs(raw);
    const reason = draftSkipReason(eligibility);
    if (reason) {
      await skipSummary(ports.store, row, reason, now, { lane: inputs.lane, language: raw.patient.language ?? 'en' });
      logger.info('Patient summary skipped', { callflowEvent: 'patient_summary.skipped', summaryId: row.id, reason });
      return 'skipped';
    }

    const outcome = await draftPatientSummary(inputs, ports.chat);
    if (outcome.kind === 'failed') {
      await failDraft(ports.store, row, outcome.code, ports.now());
      logger.warn('Patient summary draft failed', { callflowEvent: 'patient_summary.draft_failed', summaryId: row.id, code: outcome.code, modelCalls: outcome.modelCalls });
      return 'failed';
    }

    const mode = await ports.summaryMode(row.organizationId).catch(() => 'review' as const);
    const status = draftStatusFor(mode, outcome.verify.codes);
    const finished = await finishDraft(ports.store, row, {
      status,
      lane: inputs.lane,
      language: 'en',
      mode,
      draft: outcome.summary,
      draftText: outcome.rendered.text,
      codes: outcome.verify.codes,
      findings: outcome.verify.findings,
      readingGrade: outcome.verify.readingGrade,
      redFlag: outcome.rendered.redFlagFirst,
      todoItems: todoTrackerItems(outcome.summary, inputs),
      model: outcome.model,
      promptVersion: PATIENT_SUMMARY_PROMPT_VERSION,
      copyVersion: PATIENT_SUMMARY_COPY_VERSION,
      expiresAt: new Date(ports.now().getTime() + reviewTtlMs()),
      now: ports.now(),
      evidence: citedEvidence(outcome.summary, inputs),
    });
    if (!finished.ok) return 'failed';

    // At most one unsent summary per patient: older unsent drafts are replaced.
    const older = await ports.store.listSupersedablePatientSummaries(row.patientId);
    for (const o of older) {
      if (o.id === row.id || o.createdAt.getTime() >= row.createdAt.getTime()) continue;
      await supersede(ports.store, o, row.id, ports.now());
    }

    logger.info('Patient summary drafted', {
      callflowEvent: 'patient_summary.drafted',
      summaryId: row.id,
      status,
      mode,
      codes: outcome.verify.codes,
      grade: outcome.verify.readingGrade,
      modelCalls: outcome.modelCalls,
      chars: outcome.rendered.text.length,
    });
    return 'drafted';
  } catch (error) {
    logger.error('Patient summary draft step failed', error as Error, { callflowEvent: 'patient_summary.draft_error', summaryId: row.id });
    const current = await ports.store.findPatientSummaryById(row.id).catch(() => null);
    if (current?.status === 'drafting') await failDraft(ports.store, current, 'internal', ports.now()).catch(() => undefined);
    return 'failed';
  }
}

export async function processDuePatientSummaries(
  options: { ports?: PatientSummaryPorts; limit?: number } = {}
): Promise<PatientSummaryPassResult> {
  const result: PatientSummaryPassResult = { disabled: false, expired: 0, interrupted: 0, drafted: 0, skipped: 0, failed: 0, sent: 0 };
  if (!isPatientSummaryEnabled()) return { ...result, disabled: true };
  try {
    const ports = options.ports ?? realPatientSummaryPorts();
    const limit = options.limit ?? 5;
    const now = ports.now();

    for (const row of await ports.store.listExpiredPatientSummaries(now, 25)) {
      if ((await expireSummary(ports.store, row, now)).ok) result.expired += 1;
    }
    for (const row of await ports.store.listStaleSendingPatientSummaries(new Date(now.getTime() - STALE_SEND_CLAIM_MS), 25)) {
      if ((await markSendFailed(ports.store, row, 'interrupted', now)).ok) result.interrupted += 1;
    }

    for (const due of await ports.store.listDuePatientSummaryDrafts(now, new Date(now.getTime() - STALE_DRAFT_CLAIM_MS), limit)) {
      const claimed = await claimForDraft(ports.store, due, now);
      if (!claimed.ok) continue;
      const outcome = await draftOne(ports, claimed.value);
      if (outcome === 'drafted') result.drafted += 1;
      else if (outcome === 'failed') result.failed += 1;
      else result.skipped += 1;
    }

    for (const row of await ports.store.listSendablePatientSummaries(limit)) {
      const outcome = await sendPatientSummary(ports, row);
      if (outcome === 'sent') result.sent += 1;
      else if (outcome === 'skipped') result.skipped += 1;
      else if (outcome === 'failed') result.failed += 1;
    }
    return result;
  } catch (error) {
    logger.error('Patient summary pass failed', error as Error, { callflowEvent: 'patient_summary.pass_error' });
    return result;
  }
}
