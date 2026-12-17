import { createLogger } from '../../../../packages/common/src/logger';
import { OpenAIClient } from '../../../../packages/models/src/openai-client';
import type { TeachBackResult } from '../../../../packages/storage/src/db';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { teachBackAttemptRepository } from '../../../../packages/storage/src/repositories/teach-back-attempt-repository';
import { buildEdDischargeContextForPatient } from './ed-discharge-context';
import {
  ED_DIAGNOSIS_KEYS,
  buildGenericEdModuleFromDischarge,
  getEdDiagnosisModule,
  isEdDiagnosisKey,
  type TeachBackItem,
} from './ed-diagnosis-modules';
import { loadReviewedUniversalRedFlags } from './ed-universal-red-flags';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

const logger = createLogger('teach-back-scorer');

export const TEACH_BACK_SCORER_CONFIG_VERSION = 'teach-back-scorer-v1';
export const TEACH_BACK_SCORER_MODEL = resolveLlmModel('teach_back_scorer').model;
const TEACH_BACK_SCORER_TIMEOUT_MS = Math.max(
  250,
  Number.parseInt(process.env.TEACH_BACK_SCORER_TIMEOUT_MS || '8000', 10) || 8000
);

export interface TeachBackScorerProvider {
  name: string;
  score(input: {
    itemKey: string;
    elicit: string;
    mustCover: string[];
    patientWords: string;
    lang: 'en' | 'es';
  }): Promise<{
    outcome: 'correct' | 'partial' | 'incorrect';
    confidence: number;
    missingConcepts: string[];
  }>;
}

type Score = Awaited<ReturnType<TeachBackScorerProvider['score']>>;

function parseScore(raw: unknown): Score | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!['correct', 'partial', 'incorrect'].includes(String(value.outcome))) return null;

  const confidence = Number(value.confidence);
  if (!Number.isFinite(confidence) || !Array.isArray(value.missingConcepts)) return null;
  const missingConcepts = value.missingConcepts
    .filter((concept): concept is string => typeof concept === 'string')
    .map((concept) => concept.trim())
    .filter(Boolean);
  if (missingConcepts.length !== value.missingConcepts.length) return null;

  return {
    outcome: value.outcome as Score['outcome'],
    confidence: Math.min(1, Math.max(0, confidence)),
    missingConcepts,
  };
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return JSON.parse(start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed);
}

/**
 * Exported so the genuine timeout can be tested with fake timers: the
 * behaviour under test is "the provider never resolves", which cannot be
 * exercised by a provider stub that throws a timeout-shaped error — that only
 * tests the catch block. Behaviour is unchanged; only the visibility is.
 */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Teach-back scorer timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function renderPrompt(input: Parameters<TeachBackScorerProvider['score']>[0]): string {
  return `You are an independent second reader for an emergency-department discharge teach-back. Grade only what the patient actually said against the supplied required concepts. Do not defer to Heather's live-call grade, infer unstated knowledge, or add new clinical requirements.

Scoring rules:
- correct: the patient's words cover every required concept, allowing ordinary paraphrase.
- partial: the patient's words show relevant understanding but omit or muddle one or more required concepts.
- incorrect: the response is wrong, unrelated, explicitly unsure, or does not demonstrate the requested understanding.
- missingConcepts must contain only concise descriptions of required concepts not demonstrated.
- confidence must be a number from 0 to 1.
- Return strict JSON only: {"outcome":"correct|partial|incorrect","confidence":0.0,"missingConcepts":[]}.

Configuration: ${TEACH_BACK_SCORER_CONFIG_VERSION}
Language: ${input.lang}
Item key: ${input.itemKey}
Question Heather asked: ${input.elicit}
Required concepts: ${JSON.stringify(input.mustCover)}
Patient's exact words: ${JSON.stringify(input.patientWords)}`;
}

export class OpenAITeachBackScorerProvider implements TeachBackScorerProvider {
  readonly name: string;
  private readonly client: OpenAIClient;

  constructor(
    apiKey = process.env.OPENAI_API_KEY,
    model = TEACH_BACK_SCORER_MODEL
  ) {
    if (!apiKey) throw new Error('Missing required environment variable: OPENAI_API_KEY');
    this.name = model;
    this.client = new OpenAIClient(apiKey, model);
  }

  async score(input: Parameters<TeachBackScorerProvider['score']>[0]): Promise<Score> {
    const response = await withTimeout(
      this.client.chat({
        feature: 'teach_back_scorer',
        messages: [{ role: 'user', content: renderPrompt(input) }],
        temperature: 0,
        maxTokens: 300,
        reasoningEffort: resolveLlmModel('teach_back_scorer').reasoningEffort,
        response_format: { type: 'json_object' },
      }),
      TEACH_BACK_SCORER_TIMEOUT_MS
    );
    const parsed = parseScore(extractJsonObject(response.message.content ?? ''));
    if (!parsed) throw new Error('Teach-back scorer returned malformed JSON');
    return parsed;
  }
}

function findKeyedItem(
  row: Pick<TeachBackResult, 'itemKey' | 'diagnosis'>,
  patientDiagnosis?: string | null
): TeachBackItem | null {
  const diagnoses = [row.diagnosis, patientDiagnosis].filter(isEdDiagnosisKey);
  for (const diagnosis of diagnoses) {
    const item = getEdDiagnosisModule(diagnosis).teachBackItems.find(
      (candidate) => candidate.key === row.itemKey
    );
    if (item) return item;
  }

  for (const diagnosis of ED_DIAGNOSIS_KEYS) {
    const item = getEdDiagnosisModule(diagnosis).teachBackItems.find(
      (candidate) => candidate.key === row.itemKey
    );
    if (item) return item;
  }
  return null;
}

async function buildGenericItems(patientId: string): Promise<TeachBackItem[]> {
  const { context } = await buildEdDischargeContextForPatient(patientId);
  return (
    buildGenericEdModuleFromDischarge(context, loadReviewedUniversalRedFlags())?.teachBackItems ?? []
  );
}

/** Resolve the same keyed or document-grounded grading item used by the ED pilot. */
export async function resolveTeachBackItemForPatient(args: {
  patientId: string;
  row: Pick<TeachBackResult, 'itemKey' | 'diagnosis'>;
  patientDiagnosis?: string | null;
}): Promise<TeachBackItem | null> {
  const keyed = findKeyedItem(args.row, args.patientDiagnosis);
  if (keyed) return keyed;
  const genericItems = await buildGenericItems(args.patientId);
  return genericItems.find((candidate) => candidate.key === args.row.itemKey) ?? null;
}

export async function scoreTranscriptTeachBack(
  args: { patientId: string; transcriptId: string },
  deps: {
    provider?: TeachBackScorerProvider;
    getUnscored?: typeof teachBackRepository.listUnscoredForTranscript;
  } = {}
): Promise<{ scored: number; skipped: number; failed: number }> {
  const getUnscored = deps.getUnscored ?? teachBackRepository.listUnscoredForTranscript.bind(teachBackRepository);
  const rows = await getUnscored(args.transcriptId);
  if (rows.length === 0) return { scored: 0, skipped: 0, failed: 0 };

  const patient = await patientRepository.findById(args.patientId).catch(() => undefined);
  const lang: 'en' | 'es' = patient?.language === 'es' ? 'es' : 'en';
  let genericItemsPromise: Promise<TeachBackItem[]> | undefined;
  let provider = deps.provider;
  let scored = 0;
  let skipped = 0;
  let failed = 0;
  let firstFailure: unknown;
  const unresolvedKeys: string[] = [];

  for (const row of rows) {
    let item = findKeyedItem(row, patient?.edDiagnosis);
    if (!item) {
      genericItemsPromise ??= buildGenericItems(args.patientId);
      const genericItems = await genericItemsPromise.catch(() => []);
      item = genericItems.find((candidate) => candidate.key === row.itemKey) ?? null;
    }
    if (!item) {
      skipped += 1;
      unresolvedKeys.push(row.itemKey);
      continue;
    }

    try {
      provider ??= new OpenAITeachBackScorerProvider();
      const rawScore = await provider.score({
        itemKey: row.itemKey,
        elicit: item.elicit[lang],
        mustCover: item.mustCover[lang],
        patientWords: row.patientWords as string,
        lang,
      });
      const score = parseScore(rawScore);
      if (!score) throw new Error('Teach-back scorer provider returned an invalid score');
      await teachBackRepository.setScore(row.id, {
        scoredOutcome: score.outcome,
        scoredConfidence: score.confidence,
        scoredMissingConcepts: score.missingConcepts,
        scorerModel: provider.name || TEACH_BACK_SCORER_MODEL,
        required: item.priority === 1,
      });
      scored += 1;
    } catch (error) {
      failed += 1;
      firstFailure ??= error;
    }
  }

  if (unresolvedKeys.length > 0) {
    logger.warn('Teach-back scorer skipped rows without grading keys', {
      patientId: args.patientId,
      transcriptId: args.transcriptId,
      itemKeys: unresolvedKeys,
    });
  }
  if (firstFailure) {
    logger.warn('Teach-back scorer failed for one or more rows in transcript', {
      patientId: args.patientId,
      transcriptId: args.transcriptId,
      failed,
      error: firstFailure instanceof Error ? firstFailure.message : String(firstFailure),
    });
  }

  return { scored, skipped, failed };
}

/**
 * Score the ATTEMPT ledger for one contact (FEATURE_ED_COMPREHENSION).
 *
 * Same provider, same rubric, same prompt as `scoreTranscriptTeachBack` — the
 * difference is what it writes to and how the grade is anchored.
 *
 * THE GRADE IS BOUND TO THE ANSWER IT READ. `setAttemptScore` is a
 * compare-and-set on the patient's words, so if the answer changed while a slow
 * scorer was thinking, the write lands nowhere and the row is left unscored
 * rather than carrying a grade for text it never saw. On the projection table
 * that guarantee was unexpressible: the grade went on by id while the words
 * could change underneath it.
 *
 * A FAILURE IS RECORDED AS A FAILURE. `setAttemptScoringError` keeps the
 * answer and records why no grade exists, so the dashboard can show "scoring
 * failed" instead of an item that quietly looks unscored forever.
 *
 * Never throws: this runs inside a fire-and-forget post-call pass, and a
 * scorer problem must never surface as a lost call.
 */
export async function scoreTranscriptTeachBackAttempts(
  args: { patientId: string; transcriptId: string },
  deps: {
    provider?: TeachBackScorerProvider;
    getUnscored?: typeof teachBackAttemptRepository.listUnscoredForTranscript;
  } = {}
): Promise<{ scored: number; skipped: number; failed: number; stale: number }> {
  const getUnscored =
    deps.getUnscored ??
    teachBackAttemptRepository.listUnscoredForTranscript.bind(teachBackAttemptRepository);
  const rows = await getUnscored(args.transcriptId);
  if (rows.length === 0) return { scored: 0, skipped: 0, failed: 0, stale: 0 };

  const patient = await patientRepository.findById(args.patientId).catch(() => undefined);
  const lang: 'en' | 'es' = patient?.language === 'es' ? 'es' : 'en';
  let genericItemsPromise: Promise<TeachBackItem[]> | undefined;
  let provider = deps.provider;
  let scored = 0;
  let skipped = 0;
  let failed = 0;
  let stale = 0;

  for (const row of rows) {
    let item = findKeyedItem(row, patient?.edDiagnosis);
    if (!item) {
      genericItemsPromise ??= buildGenericItems(args.patientId);
      const genericItems = await genericItemsPromise.catch(() => []);
      item = genericItems.find((candidate) => candidate.key === row.itemKey) ?? null;
    }
    if (!item) {
      skipped += 1;
      continue;
    }

    try {
      provider ??= new OpenAITeachBackScorerProvider();
      const rawScore = await provider.score({
        itemKey: row.itemKey,
        elicit: item.elicit[lang],
        mustCover: item.mustCover[lang],
        patientWords: row.patientWords as string,
        lang,
      });
      const score = parseScore(rawScore);
      if (!score) throw new Error('Teach-back scorer provider returned an invalid score');
      const written = await teachBackAttemptRepository.setAttemptScore(row.id, row.patientWords, {
        ...score,
        scoredOutcome: score.outcome,
        scoredConfidence: score.confidence,
        scoredMissingConcepts: score.missingConcepts,
        scorerModel: provider.name || TEACH_BACK_SCORER_MODEL,
        scorerVersion: TEACH_BACK_SCORER_CONFIG_VERSION,
        required: item.priority === 1,
      });
      if (written) {
        scored += 1;
      } else {
        // The answer changed under us. Dropping the grade is the correct
        // outcome; the row stays unscored and will be picked up again.
        stale += 1;
        logger.info('Teach-back attempt grade discarded: the answer changed while scoring', {
          patientId: args.patientId,
          transcriptId: args.transcriptId,
          itemKey: row.itemKey,
          stage: row.stage,
        });
      }
    } catch (error) {
      failed += 1;
      await teachBackAttemptRepository
        .setAttemptScoringError(row.id, error instanceof Error ? error.message : String(error))
        .catch(() => undefined);
    }
  }

  if (failed > 0 || stale > 0) {
    logger.warn('Teach-back attempt scoring finished with unscored rows', {
      patientId: args.patientId,
      transcriptId: args.transcriptId,
      scored,
      skipped,
      failed,
      stale,
    });
  }

  return { scored, skipped, failed, stale };
}
