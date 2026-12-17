/**
 * Labels → judge pipeline (CS6): the shortest honest path from the reviewer's
 * taps to a better judge, with both safety gates kept in code:
 *
 *  1. HELDOUT firewall — the prompt builder takes ONLY a TrainOnlyLabelSource
 *     (a repository surface that structurally cannot return HELDOUT rows) and
 *     still re-verifies every row it gets, throwing on any leak. Heldout
 *     labels are used exclusively to MEASURE the judge.
 *  2. Rubric versions never activate themselves — this module can DRAFT a
 *     rubric-v{n+1} proposal (a plain object the script writes as a file for
 *     PR review); nothing here calls activateRubricVersion.
 *
 * Everything is pure/injected: the routes and scripts wire repositories and
 * the LLM in, so exemplar derivation, prompt building, agreement math (percent
 * + Cohen's kappa) and the report are all unit-testable offline.
 */
import type {
  ClinicalLabel,
  EvalRubricVersion,
  RubricDimension,
} from '../../../../packages/storage/src/schema';
import type { TranscriptTurn } from './clinical-studio-review';

// ---------------------------------------------------------------------------
// (a) Exemplars — ⭐ turns become contrastive pairs keyed by dimension.
// ---------------------------------------------------------------------------

export interface JudgeExemplar {
  /** Rubric dimension key this pair teaches (or 'general'). */
  dimension: string;
  labelId: string;
  /** What Heather actually said on the ⭐ turn (or its annotated turn text). */
  heatherSaid: string;
  /** The reviewer's note on that turn. */
  reviewerNote: string;
  /** The reviewer's own demonstration, when they left one. */
  wouldHaveSaid: string | null;
}

/**
 * Deterministic exemplar derivation: every ⭐-exemplar turn annotation on a
 * TRAIN label becomes one contrastive pair. It is keyed to the dimensions the
 * label scored non-positively (that's what the contrast demonstrates); a label
 * with no negative verdicts contributes under 'general'. Sorted stably so the
 * exported corpus files never churn.
 */
export function deriveExemplars(
  labels: ClinicalLabel[],
  turnsForLabel: (label: ClinicalLabel) => TranscriptTurn[] | null,
  dimensions: RubricDimension[]
): JudgeExemplar[] {
  const negativeValueByDimension = new Map<string, Set<string>>();
  for (const dimension of dimensions) {
    negativeValueByDimension.set(
      dimension.key,
      new Set(dimension.verdicts.filter((v) => v.polarity !== 'positive').map((v) => v.value))
    );
  }

  const exemplars: JudgeExemplar[] = [];
  for (const label of labels) {
    if (label.split !== 'TRAIN') continue; // exemplars build the prompt → TRAIN only
    const starred = (label.turnAnnotations ?? []).filter((a) => a.severity === 'exemplar');
    if (starred.length === 0) continue;
    const turns = turnsForLabel(label);

    const contrastDimensions = Object.entries(label.verdicts ?? {})
      .filter(([key, value]) => negativeValueByDimension.get(key)?.has(value))
      .map(([key]) => key)
      .sort();
    const keys = contrastDimensions.length > 0 ? contrastDimensions : ['general'];

    for (const annotation of [...starred].sort((a, b) => a.turn_idx - b.turn_idx)) {
      const turnText = turns?.find((t) => t.idx === annotation.turn_idx)?.text ?? '';
      for (const dimension of keys) {
        exemplars.push({
          dimension,
          labelId: label.id,
          heatherSaid: turnText,
          reviewerNote: annotation.text,
          wouldHaveSaid: label.wouldHaveSaidText ?? null,
        });
      }
    }
  }
  return exemplars.sort(
    (a, b) => a.dimension.localeCompare(b.dimension) || a.labelId.localeCompare(b.labelId)
  );
}

/** Group exemplars per dimension for the eval/judge/exemplars/ file layout. */
export function exemplarFilesByDimension(
  exemplars: JudgeExemplar[]
): Map<string, JudgeExemplar[]> {
  const byDimension = new Map<string, JudgeExemplar[]>();
  for (const exemplar of exemplars) {
    if (!byDimension.has(exemplar.dimension)) byDimension.set(exemplar.dimension, []);
    byDimension.get(exemplar.dimension)!.push(exemplar);
  }
  return byDimension;
}

// ---------------------------------------------------------------------------
// (b) Judge prompt — ACTIVE rubric + TRAIN exemplars only, heldout-proof.
// ---------------------------------------------------------------------------

/**
 * The ONLY label surface the prompt builder accepts. Implemented by
 * clinicalStudioRepository.listTrainLabels, whose WHERE clause is
 * split='TRAIN' — it structurally cannot return a HELDOUT row.
 */
export interface TrainOnlyLabelSource {
  listTrainLabels(rubricVersion?: number): Promise<ClinicalLabel[]>;
}

export interface BuiltJudgePrompt {
  prompt: string;
  /** Every label id that contributed — the heldout-leak test audits this. */
  sourceLabelIds: string[];
}

export async function buildJudgePrompt(input: {
  rubric: EvalRubricVersion;
  trainSource: TrainOnlyLabelSource;
  turnsForLabel: (label: ClinicalLabel) => TranscriptTurn[] | null;
  maxExemplarsPerDimension?: number;
}): Promise<BuiltJudgePrompt> {
  const labels = await input.trainSource.listTrainLabels(input.rubric.version);
  // Defense in depth: even if a future repository change leaked a row, the
  // prompt is never built from it.
  for (const label of labels) {
    if (label.split !== 'TRAIN') {
      throw new Error(`HELDOUT label ${label.id} reached the judge prompt builder`);
    }
  }

  const cap = input.maxExemplarsPerDimension ?? 3;
  const exemplars = deriveExemplars(labels, input.turnsForLabel, input.rubric.dimensions);
  const byDimension = exemplarFilesByDimension(exemplars);

  const lines: string[] = [
    'You are a clinical-call judge. Score ONE call transcript of Heather, a heart-failure',
    'follow-up voice agent, against the rubric below. For every dimension pick exactly one',
    'verdict value. Judge only what the transcript shows.',
    '',
    `RUBRIC v${input.rubric.version}:`,
  ];
  for (const dimension of input.rubric.dimensions) {
    lines.push(
      `- ${dimension.key} (${dimension.name}): ${dimension.description}` +
        ` Verdicts: ${dimension.verdicts.map((v) => v.value).join(' | ')}.`
    );
  }

  const used: string[] = [];
  for (const [dimension, pairs] of [...byDimension.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const kept = pairs.slice(0, cap);
    if (kept.length === 0) continue;
    lines.push('', `EXAMPLES — ${dimension} (from clinician reviews):`);
    for (const pair of kept) {
      lines.push(
        `* Heather said: "${pair.heatherSaid}" — clinician: "${pair.reviewerNote}"` +
          (pair.wouldHaveSaid ? ` — clinician would have said: "${pair.wouldHaveSaid}"` : '')
      );
      used.push(pair.labelId);
    }
  }

  lines.push(
    '',
    'Respond with JSON only: {"verdicts": {"<dimension_key>": "<verdict_value>", ...}}'
  );
  return { prompt: lines.join('\n'), sourceLabelIds: [...new Set(used)] };
}

// ---------------------------------------------------------------------------
// (c) Agreement — percent + Cohen's kappa, per dimension, plus the report.
// ---------------------------------------------------------------------------

export interface AgreementStats {
  n: number;
  agreementPct: number;
  /** Cohen's kappa; null when undefined (fewer than 2 rows or no variance). */
  kappa: number | null;
}

export function computeAgreement(rows: Array<{ human: string; judge: string }>): AgreementStats {
  const n = rows.length;
  if (n === 0) return { n: 0, agreementPct: 0, kappa: null };

  const agree = rows.filter((r) => r.human === r.judge).length;
  const po = agree / n;

  const categories = new Set(rows.flatMap((r) => [r.human, r.judge]));
  let pe = 0;
  for (const category of categories) {
    const humanShare = rows.filter((r) => r.human === category).length / n;
    const judgeShare = rows.filter((r) => r.judge === category).length / n;
    pe += humanShare * judgeShare;
  }
  const kappa = pe === 1 ? null : (po - pe) / (1 - pe);
  return { n, agreementPct: Math.round(po * 1000) / 10, kappa: kappa === null ? null : Math.round(kappa * 1000) / 1000 };
}

export interface JudgeDisagreement {
  labelId: string;
  transcriptId: string | null;
  scenarioId: string | null;
  dimension: string;
  human: string;
  judge: string;
}

export interface JudgeAgreementReport {
  judgeVersion: number;
  rubricVersion: number;
  generatedAt: string;
  heldoutLabels: number;
  judgedLabels: number;
  perDimension: Record<string, AgreementStats>;
  /** The reviewer's next 15-minute queue — each links to a transcript turn. */
  disagreements: JudgeDisagreement[];
  /**
   * The clinician(s) this run measured against
   * (CLINICAL_JUDGE_REFERENCE_LABELER). Empty = every labeler was counted.
   * Carried on the report so a stored number can never be read as "vs the
   * clinician" without saying which one.
   */
  referenceLabelers?: string[];
}

export function buildAgreementReport(input: {
  judgeVersion: number;
  rubricVersion: number;
  generatedAt: Date;
  dimensions: RubricDimension[];
  judged: Array<{ label: ClinicalLabel; judgeVerdicts: Record<string, string> }>;
  heldoutCount: number;
  /** Names of the clinician(s) measured against; empty = every labeler. */
  referenceLabelers?: string[];
}): JudgeAgreementReport {
  const perDimension: Record<string, AgreementStats> = {};
  const disagreements: JudgeDisagreement[] = [];

  for (const dimension of input.dimensions) {
    const rows: Array<{ human: string; judge: string }> = [];
    for (const { label, judgeVerdicts } of input.judged) {
      const human = label.verdicts?.[dimension.key];
      const judge = judgeVerdicts[dimension.key];
      if (!human || !judge) continue;
      rows.push({ human, judge });
      if (human !== judge) {
        disagreements.push({
          labelId: label.id,
          transcriptId: label.transcriptId ?? null,
          scenarioId: label.scenarioId ?? null,
          dimension: dimension.key,
          human,
          judge,
        });
      }
    }
    perDimension[dimension.key] = computeAgreement(rows);
  }

  return {
    judgeVersion: input.judgeVersion,
    rubricVersion: input.rubricVersion,
    generatedAt: input.generatedAt.toISOString(),
    heldoutLabels: input.heldoutCount,
    judgedLabels: input.judged.length,
    perDimension,
    disagreements,
    referenceLabelers: input.referenceLabelers ?? [],
  };
}

/** Parse the judge model's JSON reply into clean {dimension: verdict}. */
export function parseJudgeVerdicts(
  raw: string,
  dimensions: RubricDimension[]
): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return {};
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return {};
    }
  }
  const verdictsRaw =
    parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).verdicts ?? parsed : null;
  if (!verdictsRaw || typeof verdictsRaw !== 'object') return {};

  const allowed = new Map(dimensions.map((d) => [d.key, new Set(d.verdicts.map((v) => v.value))]));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(verdictsRaw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    if (allowed.get(key)?.has(value)) out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// (d) Rubric delta drafts — proposed, never activated.
// ---------------------------------------------------------------------------

export interface RubricProposal {
  baseVersion: number;
  proposedVersion: number;
  /** Human-readable change list; empty means nothing to propose. */
  changes: string[];
  /** The full proposed dimensions array, for the PR file. */
  dimensions: RubricDimension[];
}

/**
 * Draft a rubric-v{n+1} when TRAIN labels disagree with the current rubric's
 * shape: verdict values reviewers actually used that the rubric doesn't carry
 * are proposed as neutral options (a reviewer inventing a value is signal the
 * scale is missing a rung). Never activates anything — the caller writes the
 * proposal to a file for PR review, and returns null when there is nothing
 * worth proposing.
 */
export function proposeRubricDelta(
  trainLabels: ClinicalLabel[],
  rubric: EvalRubricVersion
): RubricProposal | null {
  const changes: string[] = [];
  const dimensions: RubricDimension[] = rubric.dimensions.map((d) => ({
    ...d,
    verdicts: [...d.verdicts],
  }));
  const byKey = new Map(dimensions.map((d) => [d.key, d]));

  const unknownValues = new Map<string, Set<string>>();
  for (const label of trainLabels) {
    if (label.split !== 'TRAIN') continue;
    for (const [key, value] of Object.entries(label.verdicts ?? {})) {
      const dimension = byKey.get(key);
      if (!dimension) continue;
      if (!dimension.verdicts.some((v) => v.value === value)) {
        if (!unknownValues.has(key)) unknownValues.set(key, new Set());
        unknownValues.get(key)!.add(value);
      }
    }
  }

  for (const [key, values] of [...unknownValues.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const dimension = byKey.get(key)!;
    for (const value of [...values].sort()) {
      dimension.verdicts.push({ value, label: value, polarity: 'neutral' });
      changes.push(`${key}: add verdict '${value}' (used by reviewers, missing from rubric v${rubric.version})`);
    }
  }

  if (changes.length === 0) return null;
  return {
    baseVersion: rubric.version,
    proposedVersion: rubric.version + 1,
    changes,
    dimensions,
  };
}
