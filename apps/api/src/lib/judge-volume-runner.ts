/**
 * Judge-at-volume sweep (CS8): score real patient calls with the judge.
 *
 * The studio's judge run measures the judge against a clinician on a handful
 * of heldout SCENARIO calls. This scores production conversations nobody sat
 * through — the only way the corpus gets past what one person had time to
 * listen to.
 *
 * FOUR things hold it back from being reckless:
 *
 *  1. It is OFF by default (FEATURE_JUDGE_AT_VOLUME) and additionally refuses
 *     to run until the studio agreement report shows the judge actually agrees
 *     with the clinician (JUDGE_VOLUME_MIN_KAPPA). An unvalidated judge
 *     scoring hundreds of real calls produces confident numbers that mean
 *     nothing, and those numbers are harder to retract than to publish.
 *  2. Every run is bounded (JUDGE_VOLUME_MAX_PER_RUN) and every row is
 *     deduped on (transcript, judge, rubric, promptHash) by a unique index, so
 *     a re-run costs nothing and two overlapping crons cannot double-charge.
 *  3. It writes to judge_production_scores, never clinical_labels — a model
 *     verdict must never be mistaken for a human one, or the judge eventually
 *     trains on its own output.
 *  4. It reads transcripts and writes verdicts. It never messages a patient,
 *     never escalates, and never writes to a patient record.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '../../../../packages/common/src/logger';
import { clinicalStudioRepository } from '../../../../packages/storage/src/repositories/clinical-studio-repository';
import { judgeProductionRepository } from '../../../../packages/storage/src/repositories/judge-production-repository';
import { OpenAIClient } from '../../../../packages/models/src/openai-client';
import { buildJudgePrompt, parseJudgeVerdicts } from './clinical-judge';
import { getLatestJudgeReport } from './clinical-judge-runner';
import { transcriptTurnsFromMessages, type TranscriptTurn } from './clinical-studio-review';
import { isFeatureEnabled } from './feature-flags';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

const logger = createLogger('judge-volume-runner');

/** One run's ceiling. A sweep is a cron job, not a backfill tool. */
const DEFAULT_MAX_PER_RUN = 25;
/** How far back a sweep will look for unscored calls. */
const DEFAULT_LOOKBACK_HOURS = 72;
/**
 * The judge must agree with the clinician at least this well on the studio
 * heldout set before it is allowed to score real calls unattended. Landis &
 * Koch "moderate"; below this the verdicts are not worth storing.
 */
const DEFAULT_MIN_KAPPA = 0.4;
/** A transcript this short is a voicemail or a hangup, not a conversation. */
const MIN_TURNS_TO_SCORE = 4;

function numberFromEnv(key: string, fallback: number): number {
  const raw = Number(process.env[key]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export interface JudgeVolumeGate {
  ok: boolean;
  reason?: string;
  /** Best per-dimension kappa on the studio heldout set. */
  bestKappa?: number | null;
  judgeVersion?: number;
}

/**
 * May the judge score real calls yet?
 *
 * Deliberately requires the studio agreement report to EXIST and to clear a
 * kappa floor on at least one dimension. "The judge has never been measured"
 * and "the judge is measured and poor" both mean no.
 */
export async function checkVolumeGate(): Promise<JudgeVolumeGate> {
  if (!isFeatureEnabled('FEATURE_JUDGE_AT_VOLUME')) {
    return { ok: false, reason: 'FEATURE_JUDGE_AT_VOLUME is off' };
  }
  if (!process.env.OPENAI_API_KEY) {
    return { ok: false, reason: 'OPENAI_API_KEY is not set' };
  }

  const report = await getLatestJudgeReport();
  if (!report) {
    return {
      ok: false,
      reason: 'No studio agreement report yet — the judge has never been measured',
    };
  }

  const minKappa = numberFromEnv('JUDGE_VOLUME_MIN_KAPPA', DEFAULT_MIN_KAPPA);
  const kappas = Object.values(report.perDimension)
    .map((stats) => stats.kappa)
    .filter((kappa): kappa is number => kappa !== null);
  const bestKappa = kappas.length > 0 ? Math.max(...kappas) : null;

  if (bestKappa === null) {
    return {
      ok: false,
      reason: 'Studio agreement has no measurable kappa yet (too few heldout labels)',
      judgeVersion: report.judgeVersion,
      bestKappa: null,
    };
  }
  if (bestKappa < minKappa) {
    return {
      ok: false,
      reason: `Best studio kappa ${bestKappa.toFixed(2)} is below the ${minKappa} floor`,
      judgeVersion: report.judgeVersion,
      bestKappa,
    };
  }
  return { ok: true, judgeVersion: report.judgeVersion, bestKappa };
}

/** Judge replies are a few thousand tokens at most; the old call sent no cap. */
const JUDGE_MAX_TOKENS = 16000;

async function judgeWithModel(
  prompt: string,
  turns: TranscriptTurn[],
  model: string
): Promise<string> {
  // chat() picks the provider and bills OPENAI_API_KEY_BACKOFFICE when set, as before.
  const client = new OpenAIClient(process.env.OPENAI_API_KEY!, model);
  const transcriptText = turns
    .map((turn) => `${turn.idx}. ${turn.role === 'assistant' ? 'Heather' : 'Patient'}: ${turn.text}`)
    .join('\n');
  const completion = await client.chat({
    feature: 'judge_volume',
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

export interface JudgeVolumeSummary {
  scored: number;
  skipped: number;
  failed: number;
  gate: JudgeVolumeGate;
}

const JUDGE_VOLUME_LEASE = 'judge_volume';
const JUDGE_VOLUME_LEASE_TTL_MS = 30 * 60_000;

/**
 * One sweep at a time. Two sweeps at once listed the same unscored transcripts
 * and both paid for the model call; the unique index only stopped the second
 * row. A lease that cannot be checked lets the sweep go ahead, as before.
 */
export async function runJudgeVolumeSweep(options?: {
  llm?: (prompt: string, turns: TranscriptTurn[], model: string) => Promise<string>;
  maxPerRun?: number;
  organizationId?: string | null;
  now?: () => Date;
  lease?: Pick<typeof import('../../../../packages/storage/src/lib/job-lease'), 'tryAcquireLease' | 'releaseLease'>;
}): Promise<JudgeVolumeSummary> {
  const lease = options?.lease ?? (await import('../../../../packages/storage/src/lib/job-lease'));
  const owner = randomUUID();
  const held = await lease.tryAcquireLease({ name: JUDGE_VOLUME_LEASE, owner, ttlMs: JUDGE_VOLUME_LEASE_TTL_MS });
  if (held === 'held') {
    logger.info('Judge volume sweep stood down', { reason: 'another sweep is running' });
    return { scored: 0, skipped: 0, failed: 0, gate: { ok: false, reason: 'Another judge volume sweep is running' } };
  }
  try {
    return await runJudgeVolumeSweepUnlocked(options);
  } finally {
    if (held === 'acquired') await lease.releaseLease({ name: JUDGE_VOLUME_LEASE, owner });
  }
}

async function runJudgeVolumeSweepUnlocked(options?: {
  llm?: (prompt: string, turns: TranscriptTurn[], model: string) => Promise<string>;
  maxPerRun?: number;
  organizationId?: string | null;
  now?: () => Date;
}): Promise<JudgeVolumeSummary> {
  const gate = await checkVolumeGate();
  if (!gate.ok) {
    logger.info('Judge volume sweep stood down', { reason: gate.reason });
    return { scored: 0, skipped: 0, failed: 0, gate };
  }

  const rubric = await clinicalStudioRepository.getActiveRubric();
  if (!rubric) {
    return {
      scored: 0,
      skipped: 0,
      failed: 0,
      gate: { ok: false, reason: 'No active rubric' },
    };
  }

  // The prompt is built from TRAIN exemplars exactly as the studio judge does,
  // so a production verdict and a studio verdict are the same measurement.
  const trainLabels = await clinicalStudioRepository.listTrainLabels(rubric.version);
  const transcriptIds = [
    ...new Set(trainLabels.map((l) => l.transcriptId).filter((id): id is string => !!id)),
  ];
  const { transcriptRepository } = await import(
    '../../../../packages/storage/src/repositories/transcript-repository'
  );
  const turnsCache = new Map<string, TranscriptTurn[] | null>();
  for (const id of transcriptIds) {
    const transcript = await transcriptRepository.findById(id);
    turnsCache.set(id, transcript ? transcriptTurnsFromMessages(transcript.messages) : null);
  }

  const { prompt } = await buildJudgePrompt({
    rubric,
    trainSource: clinicalStudioRepository,
    turnsForLabel: (label) => (label.transcriptId ? turnsCache.get(label.transcriptId) ?? null : null),
  });
  const promptHash = createHash('sha256').update(prompt).digest('hex');
  const model = resolveLlmModel('judge_volume').model;

  const now = (options?.now ?? (() => new Date()))();
  const lookbackHours = numberFromEnv('JUDGE_VOLUME_LOOKBACK_HOURS', DEFAULT_LOOKBACK_HOURS);
  const since = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
  const limit = options?.maxPerRun ?? numberFromEnv('JUDGE_VOLUME_MAX_PER_RUN', DEFAULT_MAX_PER_RUN);

  const candidates = await judgeProductionRepository.listUnscoredTranscripts({
    judgeVersion: gate.judgeVersion!,
    rubricVersion: rubric.version,
    promptHash,
    since,
    limit,
    organizationId: options?.organizationId ?? null,
  });

  const llm = options?.llm ?? judgeWithModel;
  let scored = 0;
  let skipped = 0;
  let failed = 0;

  for (const candidate of candidates) {
    const turns = transcriptTurnsFromMessages(candidate.messages);
    // A voicemail or an immediate hangup has nothing to score; storing a
    // verdict on it would drag every trend toward whatever the model guesses
    // from two lines.
    if (!turns || turns.length < MIN_TURNS_TO_SCORE) {
      skipped += 1;
      continue;
    }

    const startedAt = Date.now();
    try {
      const raw = await llm(prompt, turns, model);
      const verdicts = parseJudgeVerdicts(raw, rubric.dimensions);
      const unscored = rubric.dimensions
        .map((d) => d.key)
        .filter((key) => !(key in verdicts));

      await judgeProductionRepository.record({
        transcriptId: candidate.id,
        patientId: candidate.patientId,
        organizationId: candidate.organizationId,
        channel: candidate.channel,
        rubricVersion: rubric.version,
        judgeVersion: gate.judgeVersion!,
        model,
        promptHash,
        verdicts,
        unscoredDimensions: unscored,
        selectionReason: 'sampled',
        latencyMs: Date.now() - startedAt,
      });
      scored += 1;
    } catch (error) {
      failed += 1;
      // The row is still written, with the error and no verdicts, so a
      // systematically failing config is visible instead of looking like an
      // empty queue (which is exactly how the 429 hid for two weeks).
      await judgeProductionRepository
        .record({
          transcriptId: candidate.id,
          patientId: candidate.patientId,
          organizationId: candidate.organizationId,
          channel: candidate.channel,
          rubricVersion: rubric.version,
          judgeVersion: gate.judgeVersion!,
          model,
          promptHash,
          verdicts: {},
          unscoredDimensions: rubric.dimensions.map((d) => d.key),
          selectionReason: 'sampled',
          latencyMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        })
        .catch(() => undefined);
      logger.warn('Judge scoring failed for one transcript', {
        transcriptId: candidate.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  logger.info('Judge volume sweep finished', { scored, skipped, failed, model });
  return { scored, skipped, failed, gate };
}
