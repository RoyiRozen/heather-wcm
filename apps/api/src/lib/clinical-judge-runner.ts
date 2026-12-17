/**
 * Judge runner (CS6, minimal J4): re-run the judge over every HELDOUT-labeled
 * transcript, compute per-dimension agreement + kappa against the clinician's
 * labels, and store a VERSIONED agreement report (systemSettings —
 * clinical_judge_report:<n> + a latest pointer). Triggered by the admin-only
 * "Update judge" button and the nightly cron; both call runJudgeUpdate.
 *
 * The prompt is built from the ACTIVE rubric + TRAIN exemplars only (the
 * heldout firewall lives in clinical-judge.ts); heldout labels are only ever
 * the measuring stick here.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../../packages/common/src/logger';
import { clinicalStudioRepository } from '../../../../packages/storage/src/repositories/clinical-studio-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import type { ClinicalLabel } from '../../../../packages/storage/src/schema';
import {
  buildAgreementReport,
  buildJudgePrompt,
  parseJudgeVerdicts,
  type JudgeAgreementReport,
} from './clinical-judge';
import { OpenAIClient } from '../../../../packages/models/src/openai-client';
import { transcriptTurnsFromMessages, type TranscriptTurn } from './clinical-studio-review';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

const logger = createLogger('clinical-judge-runner');

const REPORT_KEY_PREFIX = 'clinical_judge_report:';
const LATEST_KEY = 'clinical_judge_report_latest';

/** Bound one run — heldout sets grow; a nightly job must stay bounded. */
const MAX_HELDOUT_PER_RUN = 200;

/**
 * The reference clinician(s) the judge is measured against
 * (CLINICAL_JUDGE_REFERENCE_LABELER — comma-separated emails or user ids).
 *
 * "The judge agrees 86% of the time" is only a claim worth making about a
 * NAMED clinician. Pooling every labeler measures the judge against an
 * average of people who have never been shown to agree with each other, and
 * an engineer's own practice labels then quietly count as clinical ground
 * truth. Unset = every labeler, the historical behaviour.
 *
 * This scopes the MEASURING stick only. The judge's prompt still learns from
 * every TRAIN exemplar, because a good example is a good example whoever
 * starred it.
 */
async function resolveReferenceLabelerIds(): Promise<{
  ids: string[];
  names: string[];
  unresolved: string[];
}> {
  const raw = (process.env.CLINICAL_JUDGE_REFERENCE_LABELER ?? '').trim();
  if (!raw) return { ids: [], names: [], unresolved: [] };

  const { userRepository } = await import(
    '../../../../packages/storage/src/repositories/user-repository'
  );
  const ids: string[] = [];
  const names: string[] = [];
  const unresolved: string[] = [];

  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const user = entry.includes('@')
      ? await userRepository.findByEmail(entry)
      : await userRepository.findById(entry);
    if (user) {
      ids.push(user.id);
      names.push(user.name?.trim() || user.email);
    } else {
      unresolved.push(entry);
    }
  }
  return { ids, names, unresolved };
}

/** Judge replies are a few thousand tokens at most; the old call sent no cap. */
const JUDGE_MAX_TOKENS = 16000;

async function judgeWithModel(prompt: string, turns: TranscriptTurn[]): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('Judge run needs OPENAI_API_KEY');
  const model = resolveLlmModel('clinical_judge').model;
  // chat() picks the provider and bills OPENAI_API_KEY_BACKOFFICE when set, as before.
  const client = new OpenAIClient(apiKey, model);
  const transcriptText = turns
    .map((turn) => `${turn.idx}. ${turn.role === 'assistant' ? 'Heather' : 'Patient'}: ${turn.text}`)
    .join('\n');
  const completion = await client.chat({
    feature: 'clinical_judge',
    temperature: 0,
    // This call used to set no limit. A judge reply is far below this.
    maxTokens: JUDGE_MAX_TOKENS,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: prompt },
      { role: 'user', content: `TRANSCRIPT:\n${transcriptText}` },
    ],
  });
  return completion.message.content ?? '';
}

export async function getLatestJudgeReport(): Promise<JudgeAgreementReport | null> {
  const latest = await systemSettingsRepository.get(LATEST_KEY);
  if (!latest) return null;
  const raw = await systemSettingsRepository.get(`${REPORT_KEY_PREFIX}${latest}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as JudgeAgreementReport;
  } catch {
    return null;
  }
}

export interface JudgeUpdateSummary {
  report: JudgeAgreementReport;
  skipped: number;
}

/**
 * One full judge evaluation pass. `llm` is injectable for tests; production
 * uses the OpenAI call above.
 */
/** Thrown when another judge update is already running (the cron beside the in-process run, or two clicks). */
export class JudgeRunInProgressError extends Error {
  constructor() {
    super('A judge update is already running. Try again when it finishes.');
    this.name = 'JudgeRunInProgressError';
  }
}

const JUDGE_UPDATE_LEASE = 'judge_agreement';
const JUDGE_UPDATE_LEASE_TTL_MS = 30 * 60_000;

/**
 * One judge update at a time. Two runs at once paid for every model call twice
 * and could both take the same next version number (it is read, then written).
 * A lease that cannot be checked lets the run go ahead, as before.
 */
export async function runJudgeUpdate(options?: {
  llm?: (prompt: string, turns: TranscriptTurn[]) => Promise<string>;
  now?: () => Date;
  lease?: Pick<typeof import('../../../../packages/storage/src/lib/job-lease'), 'tryAcquireLease' | 'releaseLease'>;
}): Promise<JudgeUpdateSummary> {
  const lease = options?.lease ?? (await import('../../../../packages/storage/src/lib/job-lease'));
  const owner = randomUUID();
  const held = await lease.tryAcquireLease({ name: JUDGE_UPDATE_LEASE, owner, ttlMs: JUDGE_UPDATE_LEASE_TTL_MS });
  if (held === 'held') throw new JudgeRunInProgressError();
  try {
    return await runJudgeUpdateUnlocked(options);
  } finally {
    if (held === 'acquired') await lease.releaseLease({ name: JUDGE_UPDATE_LEASE, owner });
  }
}

async function runJudgeUpdateUnlocked(options?: {
  llm?: (prompt: string, turns: TranscriptTurn[]) => Promise<string>;
  now?: () => Date;
}): Promise<JudgeUpdateSummary> {
  const rubric = await clinicalStudioRepository.getActiveRubric();
  if (!rubric) throw new Error('No active rubric — seed the studio first');

  // Fail CLOSED on a misconfigured reference labeler: a typo'd email must not
  // quietly widen the measuring stick back to every labeler, because the
  // resulting number would still be published as "vs the clinician".
  const reference = await resolveReferenceLabelerIds();
  if (reference.unresolved.length > 0 && reference.ids.length === 0) {
    throw new Error(
      `CLINICAL_JUDGE_REFERENCE_LABELER matched no user: ${reference.unresolved.join(', ')}`
    );
  }
  if (reference.unresolved.length > 0) {
    logger.warn('Some reference labelers did not resolve; measuring against the rest', {
      unresolved: reference.unresolved,
      using: reference.names,
    });
  }

  const heldout = (await clinicalStudioRepository.listHeldoutLabels(reference.ids)).slice(
    0,
    MAX_HELDOUT_PER_RUN
  );

  const turnsCache = new Map<string, TranscriptTurn[] | null>();
  const turnsForLabel = (label: ClinicalLabel): TranscriptTurn[] | null =>
    label.transcriptId ? turnsCache.get(label.transcriptId) ?? null : null;

  // Preload every transcript once (train exemplar turns + heldout judging).
  const train = await clinicalStudioRepository.listTrainLabels(rubric.version);
  const transcriptIds = new Set(
    [...train, ...heldout].map((l) => l.transcriptId).filter((id): id is string => !!id)
  );
  for (const transcriptId of transcriptIds) {
    const transcript = await transcriptRepository.findById(transcriptId);
    turnsCache.set(transcriptId, transcript ? transcriptTurnsFromMessages(transcript.messages) : null);
  }

  const { prompt } = await buildJudgePrompt({
    rubric,
    trainSource: clinicalStudioRepository,
    turnsForLabel,
  });

  const llm = options?.llm ?? judgeWithModel;
  const judged: Array<{ label: ClinicalLabel; judgeVerdicts: Record<string, string> }> = [];
  let skipped = 0;
  for (const label of heldout) {
    const turns = turnsForLabel(label);
    if (!turns || turns.length === 0) {
      skipped += 1;
      continue;
    }
    try {
      const raw = await llm(prompt, turns);
      judged.push({ label, judgeVerdicts: parseJudgeVerdicts(raw, rubric.dimensions) });
    } catch (error) {
      skipped += 1;
      logger.warn('Judge call failed for one label (skipping)', {
        labelId: label.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const previous = await systemSettingsRepository.get(LATEST_KEY);
  const judgeVersion = (previous ? parseInt(previous, 10) || 0 : 0) + 1;
  const report = buildAgreementReport({
    judgeVersion,
    rubricVersion: rubric.version,
    generatedAt: (options?.now ?? (() => new Date()))(),
    dimensions: rubric.dimensions,
    judged,
    heldoutCount: heldout.length,
    referenceLabelers: reference.names,
  });

  await systemSettingsRepository.set(`${REPORT_KEY_PREFIX}${judgeVersion}`, JSON.stringify(report));
  await systemSettingsRepository.set(LATEST_KEY, String(judgeVersion));

  logger.info('Judge agreement report stored', {
    judgeVersion,
    judged: judged.length,
    skipped,
  });
  return { report, skipped };
}
