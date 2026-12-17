/**
 * SDOH code bank — the side effects (FEATURE_SDOH_CODE_CAPTURE, off by default).
 *
 * enqueue (voice call end / SMS gone quiet)
 *   ──► one sdoh_capture_runs row per transcript (unique, idempotent)
 *   ──► every-minute pass claims due runs (compare-and-set)
 *   ──► reasoning model (JSON, closed catalog) ──► crossCheckSdohCandidates
 *   ──► each suggestion joins an open/recently-accepted row for the same
 *       (patient, code) as fresh evidence, or becomes a new 'suggested' row.
 *
 * Fire-and-forget at the call site: a failure here costs a suggestion, never a
 * call or a page. Nothing pages, texts or dials from this module, and the
 * status of a capture is never written here (sdoh-code-review.ts owns that).
 * Rides the existing every-minute pass; no new cron.
 */
import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { sdohCodeRepository } from '../../storage/src/repositories/sdoh-code-repository';
import type { SdohCaptureRun } from '../../storage/src/schema';
import { isFeatureEnabled } from '../../../apps/api/src/lib/feature-flags';
import {
  SDOH_CODE_CAPTURE_CONFIG_VERSION,
  crossCheckSdohCandidates,
  loadSdohCodeBank,
  parseSdohModelOutput,
  renderSdohCapturePrompt,
  type SdohTurn,
} from './sdoh-code-capture';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('sdoh-code-capture');

export const SDOH_CAPTURE_MODEL = resolveLlmModel('sdoh_capture').model;
/** Voice runs wait this long so the transcript is fully flushed. */
const VOICE_DELAY_MS = 2 * 60 * 1000;
/** An SMS conversation is "over" after this much quiet (same as the safety audit). */
const SMS_QUIET_MS = 10 * 60 * 1000;
/** Only look back this far for quiet SMS conversations (no backfill on flag flip). */
const SMS_LOOKBACK_MS = 48 * 60 * 60 * 1000;
/** A repeat mention within this window of an acceptance corroborates it instead of re-suggesting. */
const ACCEPTED_MERGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Dates of service are recorded in the program's home time zone. */
const DATE_OF_SERVICE_TZ = 'America/New_York';

export function isSdohCodeCaptureEnabled(): boolean {
  return isFeatureEnabled('FEATURE_SDOH_CODE_CAPTURE');
}

export function dateOfServiceFor(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: DATE_OF_SERVICE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  return parts; // en-CA formats as YYYY-MM-DD
}

/** Transcript messages → numbered patient/assistant turns (tool/system turns dropped). */
export function transcriptToSdohTurns(messages: unknown): SdohTurn[] {
  if (!Array.isArray(messages)) return [];
  const turns: SdohTurn[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || !content.trim()) continue;
    turns.push({ role, content });
  }
  return turns;
}

export async function enqueueSdohCapture(params: {
  transcriptId: string;
  patientId: string;
  channel: 'voice' | 'sms' | 'web';
  now?: Date;
}): Promise<void> {
  if (!isSdohCodeCaptureEnabled()) return;
  const now = params.now ?? new Date();
  await sdohCodeRepository.enqueueRun({
    transcriptId: params.transcriptId,
    patientId: params.patientId,
    channel: params.channel,
    status: 'queued',
    eligibleAt: new Date(now.getTime() + (params.channel === 'voice' ? VOICE_DELAY_MS : 0)),
    configVersion: SDOH_CODE_CAPTURE_CONFIG_VERSION,
  });
}

export type SdohChat = (prompt: string) => Promise<{ content: string | null; model: string }>;

function defaultChat(): SdohChat {
  return async (prompt) => {
    if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for SDOH code capture');
    const client = new OpenAIClient(process.env.OPENAI_API_KEY, SDOH_CAPTURE_MODEL);
    const res = await client.chat({
      feature: 'sdoh_capture',
      reasoningEffort: resolveLlmModel('sdoh_capture').reasoningEffort,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      maxTokens: 2000,
      response_format: { type: 'json_object' },
    });
    return { content: res.message.content, model: res.model ?? client.model };
  };
}

/** Runs one claimed pass. Exported for the sim and tests (inject `chat`). */
export async function runSdohCapture(
  run: SdohCaptureRun,
  deps: { chat?: SdohChat; now?: Date } = {}
): Promise<{ suggested: number; merged: number; rejected: number }> {
  const now = deps.now ?? new Date();
  const transcript = await transcriptRepository.findById(run.transcriptId);
  if (!transcript) throw new Error(`transcript not found: ${run.transcriptId}`);

  const turns = transcriptToSdohTurns(transcript.messages);
  if (!turns.some((t) => t.role === 'user')) {
    await sdohCodeRepository.finishRun(run.id, { status: 'skipped', error: 'no patient turns' }, now);
    return { suggested: 0, merged: 0, rejected: 0 };
  }

  const { catalog } = loadSdohCodeBank();
  const chat = deps.chat ?? defaultChat();
  const { content, model } = await chat(renderSdohCapturePrompt(turns, catalog));
  const candidates = parseSdohModelOutput(content ?? '');
  const dateOfService = dateOfServiceFor(new Date(transcript.startedAt));
  const channel = run.channel ?? transcript.channel ?? 'voice';
  const { suggestions, rejected } = crossCheckSdohCandidates({ candidates, turns, catalog, dateOfService });

  let created = 0;
  let merged = 0;
  for (const s of suggestions) {
    const evidenceItem = {
      transcriptId: run.transcriptId,
      turnIndex: s.evidence.turnIndex,
      quote: s.evidence.quote,
      channel,
      dateOfService,
      runId: run.id,
    };
    const target = await sdohCodeRepository.findMergeTarget(
      run.patientId,
      s.code,
      new Date(now.getTime() - ACCEPTED_MERGE_WINDOW_MS)
    );
    if (target) {
      await sdohCodeRepository.appendEvidence(target.id, evidenceItem, now);
      merged++;
      continue;
    }
    await sdohCodeRepository.create({
      patientId: run.patientId,
      code: s.code,
      codeTitle: s.title,
      domain: s.domain,
      summary: s.summary,
      pairingNote: s.pairing,
      catalogVersion: catalog.version,
      codeSetRelease: `${catalog.codeSet.name} ${catalog.codeSet.release}`,
      status: 'suggested',
      confidence: s.confidence,
      rationale: s.rationale,
      channel,
      dateOfService,
      firstTranscriptId: run.transcriptId,
      evidence: [evidenceItem],
      checks: s.checks,
      ruleIds: s.ruleIds,
    });
    created++;
  }

  await sdohCodeRepository.finishRun(
    run.id,
    { status: 'completed', model, catalogVersion: catalog.version, suggestedCount: created + merged, rejected },
    now
  );
  return { suggested: created, merged, rejected: rejected.length };
}

/**
 * The every-minute pass: discover quiet SMS conversations, then process due runs.
 * No-op when the flag is off.
 */
export async function processDueSdohCaptures(
  options: { limit?: number; now?: Date; chat?: SdohChat } = {}
): Promise<{ disabled: boolean; discoveredSms: number; processed: number; failed: number; suggested: number }> {
  if (!isSdohCodeCaptureEnabled()) return { disabled: true, discoveredSms: 0, processed: 0, failed: 0, suggested: 0 };
  const now = options.now ?? new Date();

  let discoveredSms = 0;
  const quiet = await sdohCodeRepository.findQuietSmsTranscriptsWithoutRun(
    new Date(now.getTime() - SMS_QUIET_MS),
    new Date(now.getTime() - SMS_LOOKBACK_MS)
  );
  for (const t of quiet) {
    if (!t.patientId) continue;
    const row = await sdohCodeRepository.enqueueRun({
      transcriptId: t.id,
      patientId: t.patientId,
      channel: 'sms',
      status: 'queued',
      eligibleAt: now,
      configVersion: SDOH_CODE_CAPTURE_CONFIG_VERSION,
    });
    if (row) discoveredSms++;
  }

  const due = await sdohCodeRepository.findDueRuns(now, options.limit ?? 5);
  let processed = 0;
  let failed = 0;
  let suggested = 0;
  for (const queued of due) {
    const run = await sdohCodeRepository.claimRun(queued.id, now);
    if (!run) continue;
    processed++;
    try {
      const result = await runSdohCapture(run, { chat: options.chat, now });
      suggested += result.suggested + result.merged;
    } catch (error) {
      failed++;
      logger.error('SDOH code capture run failed', error as Error, { runId: run.id, transcriptId: run.transcriptId });
      await sdohCodeRepository.finishRun(
        run.id,
        { status: 'failed', error: error instanceof Error ? error.message.slice(0, 500) : String(error) },
        now
      );
    }
  }
  return { disabled: false, discoveredSms, processed, failed, suggested };
}
