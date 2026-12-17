/**
 * Baseline Reasoning Engine
 * -------------------------
 * Operationalizes Dr. Daniels' core principle: a finding should escalate because
 * it is **NEW or WORSENING vs. the patient's own baseline** (and rises further
 * when symptoms **cluster**) — not merely because a symptom is mentioned.
 *
 * This module does two things:
 *   1. Assembles a `PatientBaselineSnapshot` from the chart (case context,
 *      baseline weight, disease phase, discharge date), the patient's Memory V2
 *      topic state, and the
 *      most recent prior session — the same material the prompt already exposes,
 *      but here in a structured, queryable form.
 *   2. Provides PURE, deterministic functions that classify a detected finding as
 *      new / worsening / stable-at-baseline / unknown, count symptom clustering,
 *      and adjust an escalation accordingly (suppress stable-at-baseline,
 *      raise on clustering / recent discharge, and enrich the care-team reason).
 *
 * The pure functions take a snapshot + transcript and are unit-tested without I/O.
 * The deterministic weight-vs-baseline math already lives in `risk-calculator.ts`;
 * this extends the same "compare to baseline" idea to the other HF symptoms.
 */

import { createLogger } from '../../common/src/logger';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { patientMemoryV2Repository } from '../../storage/src/repositories/patient-memory-v2-repository';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { getClinicalReviewCriterion } from './clinical-review-rubric';
import { clinicalMonitoringListener } from './clinical-monitoring-listener';
import { zoneForLevel, type EscalationLevel, type EscalationZone } from './escalation-zones';

const logger = createLogger('baseline-reasoning');

export type FindingBaselineStatus = 'new' | 'worsening' | 'stable_at_baseline' | 'unknown';

export interface PatientBaselineSnapshot {
  patientId: string;
  /** Lowercased blob of chart + memory + last-session text used for membership checks. */
  baselineText: string;
  baselineWeightLbs: number | null;
  diseasePhase: string | null;
  /** Discharged within the last 7 days (a Dr. Daniels high-risk modifier). */
  recentlyDischarged: boolean;
  builtAt: number;
}

export interface FindingBaselineAssessment {
  status: FindingBaselineStatus;
  rationale: string;
  evidence: string[];
}

export interface ReportBaselineAssessment {
  /** Keyed by criterionId. */
  perFinding: Record<string, FindingBaselineAssessment>;
  /** Number of distinct concerning symptom categories present in this turn. */
  clusterCount: number;
  anyNewOrWorsening: boolean;
}

export interface BaselineAdjustedEscalation {
  level: EscalationLevel;
  zone: EscalationZone;
  reason: string;
  /** True when the finding is stable-at-baseline and should not escalate. */
  suppress: boolean;
  status: FindingBaselineStatus;
  clusterCount: number;
}

// ─── Linguistic markers (deterministic) ──────────────────────────────────────

const NEW_MARKERS: RegExp[] = [
  /\bnew\b/i,
  /\bnever (?:had|felt|been|experienced)\b/i,
  /\bfirst time\b/i,
  /\bjust started\b/i,
  /\bstarted (?:to|having|feeling|getting)\b/i,
  /\bcame on\b/i,
  /\ball of a sudden\b/i,
  /\bout of nowhere\b/i,
  /\bhaven't had (?:this|that) before\b/i,
];

const WORSENING_MARKERS: RegExp[] = [
  /\bworse\b/i,
  /\bworsen(?:ing|ed)?\b/i,
  /\bgetting worse\b/i,
  /\bmore than (?:usual|before|normal)\b/i,
  /\bincreas(?:ed|ing)\b/i,
  /\bharder (?:to|than)\b/i,
  /\bworse than (?:usual|before|yesterday|last)\b/i,
  /\bbeen (?:more|extra)\b/i,
  /\bcan't keep up\b/i,
  /\bnot as good as\b/i,
];

const STABILITY_MARKERS: RegExp[] = [
  /\bsame as (?:usual|always|before)\b/i,
  /\babout the same\b/i,
  /\bmy usual\b/i,
  /\bno change\b/i,
  /\bnothing(?:'s| has)? changed\b/i,
  /\bat baseline\b/i,
  /\blike (?:always|usual|normal)\b/i,
  /\b(?:it's|its|been) stable\b/i,
  /\bnothing new\b/i,
  /\bunchanged\b/i,
];

/** Only check baseline membership for reasonably specific keywords. */
function meaningfulKeywords(keywords: string[]): string[] {
  return keywords
    .map((k) => k.toLowerCase().trim())
    .filter((k) => k.length >= 4);
}

function anyMatch(patterns: RegExp[], text: string): boolean {
  return patterns.some((re) => re.test(text));
}

// ─── Pure classification ─────────────────────────────────────────────────────

/**
 * Classify a single finding against the patient's baseline using deterministic
 * language markers plus baseline membership (does the symptom already appear in
 * the chart/memory/last session?).
 */
export function classifyAgainstBaseline(params: {
  keywords: string[];
  transcript: string;
  snapshot: PatientBaselineSnapshot | null;
}): FindingBaselineAssessment {
  const transcript = params.transcript || '';
  const hasNew = anyMatch(NEW_MARKERS, transcript);
  const hasWorse = anyMatch(WORSENING_MARKERS, transcript);
  const hasStable = anyMatch(STABILITY_MARKERS, transcript);

  const baselineText = params.snapshot?.baselineText || '';
  const keys = meaningfulKeywords(params.keywords);
  const knownAtBaseline =
    baselineText.length > 0 && keys.some((k) => baselineText.includes(k));

  const evidence: string[] = [];
  if (hasNew) evidence.push('patient signalled this is new');
  if (hasWorse) evidence.push('patient signalled this is worse than usual');
  if (hasStable) evidence.push('patient described it as unchanged / usual');
  if (knownAtBaseline) evidence.push('symptom already documented at baseline');

  // Explicit stability with no new/worse language → stable at baseline.
  if (hasStable && !hasNew && !hasWorse) {
    return {
      status: 'stable_at_baseline',
      rationale: 'Patient reports the symptom is unchanged from their usual baseline.',
      evidence,
    };
  }

  if (hasWorse) {
    return {
      status: 'worsening',
      rationale: 'Patient describes the symptom as worse than their usual baseline.',
      evidence,
    };
  }

  if (hasNew) {
    return {
      status: knownAtBaseline ? 'worsening' : 'new',
      rationale: knownAtBaseline
        ? 'Patient calls it new, but it is documented at baseline — treating as a flare/worsening.'
        : 'Patient describes a symptom not present at baseline.',
      evidence,
    };
  }

  if (!knownAtBaseline && baselineText.length > 0) {
    return {
      status: 'new',
      rationale: 'Symptom is not documented at baseline and was raised now.',
      evidence,
    };
  }

  return {
    status: 'unknown',
    rationale: 'Not enough signal to tell whether this is new, worse, or stable vs. baseline.',
    evidence,
  };
}

/**
 * Assess the whole turn: classify every detected finding and count how many
 * distinct concerning categories are present (clustering).
 */
export function assessReportAgainstBaseline(
  transcript: string,
  snapshot: PatientBaselineSnapshot | null
): ReportBaselineAssessment {
  const matches = clinicalMonitoringListener.evaluateTranscript(transcript);
  const perFinding: Record<string, FindingBaselineAssessment> = {};
  const concerningFindings = new Set<string>();
  let anyNewOrWorsening = false;

  for (const match of matches) {
    const criterion = getClinicalReviewCriterion(match.criterionId);
    const keywords = criterion?.keywords ?? match.matchedKeywords;
    const assessment = classifyAgainstBaseline({ keywords, transcript, snapshot });
    perFinding[match.criterionId] = assessment;

    const isBaselineSensitive = criterion?.requiresBaselineComparison ?? false;
    // A finding counts toward clustering when it is concerning: either it is a
    // baseline-sensitive symptom that is new/worsening, or it is an always-acute
    // criterion (not baseline-sensitive) that fired at all.
    const concerning = isBaselineSensitive
      ? assessment.status === 'new' || assessment.status === 'worsening'
      : true;
    if (concerning) {
      concerningFindings.add(match.criterionId);
    }
    if (assessment.status === 'new' || assessment.status === 'worsening') {
      anyNewOrWorsening = true;
    }
  }

  return {
    perFinding,
    // Number of distinct concerning findings present this turn (Dr. Daniels:
    // associated/clustered symptoms matter more than a single change).
    clusterCount: concerningFindings.size,
    anyNewOrWorsening,
  };
}

function raiseLevel(level: EscalationLevel): EscalationLevel {
  // Conservative single-step raise. Clustering / recent discharge can move
  // moderate → urgent, but never auto-promote to emergency (RED) from heuristics.
  return level === 'moderate' ? 'urgent' : level;
}

/**
 * Adjust an escalation candidate using baseline reasoning.
 *
 * - Suppression for stable-at-baseline findings is only applied when `allowSuppress`
 *   is true (i.e. the fuzzy model-listener path), never for deterministic
 *   auto-safety signals or explicit assistant tool calls.
 * - Clustering (≥2 concurrent concerning categories) or recent discharge raises a
 *   moderate finding to urgent.
 * - The care-team `reason` is enriched with the new/worsening/stable judgment.
 */
export function adjustEscalationForBaseline(params: {
  promptType: string;
  level: EscalationLevel;
  reason: string;
  transcript: string;
  snapshot: PatientBaselineSnapshot | null;
  allowSuppress: boolean;
}): BaselineAdjustedEscalation {
  const { promptType, transcript, snapshot } = params;
  const criterion = getClinicalReviewCriterion(promptType);
  const requiresBaseline = criterion?.requiresBaselineComparison ?? false;

  const report = assessReportAgainstBaseline(transcript, snapshot);
  const keywords = criterion?.keywords ?? [];
  const finding =
    report.perFinding[criterion?.id ?? promptType] ??
    classifyAgainstBaseline({ keywords, transcript, snapshot });

  let level = params.level;
  let suppress = false;
  const notes: string[] = [];

  if (requiresBaseline) {
    switch (finding.status) {
      case 'new':
        notes.push('NEW vs baseline');
        break;
      case 'worsening':
        notes.push('WORSENING vs baseline');
        break;
      case 'stable_at_baseline':
        notes.push('reported stable vs baseline');
        // Only suppress when the model-listener flagged it AND there is no
        // co-occurring cluster of concerning symptoms.
        if (params.allowSuppress && report.clusterCount < 2) {
          suppress = true;
        }
        break;
      case 'unknown':
        notes.push('baseline unclear');
        break;
    }
  }

  // Clustering raises a moderate finding to urgent (Dr. Daniels: associated
  // symptoms matter). Skip if we are suppressing.
  if (!suppress && report.clusterCount >= 2 && level === 'moderate') {
    level = raiseLevel(level);
    notes.push(`${report.clusterCount} concurrent symptom categories`);
  }

  // Recently discharged is a high-risk modifier: a moderate change becomes urgent.
  if (!suppress && snapshot?.recentlyDischarged && level === 'moderate') {
    level = raiseLevel(level);
    notes.push('recently discharged');
  }

  const reason =
    notes.length > 0 ? `${params.reason} [${notes.join('; ')}]` : params.reason;

  return {
    level,
    zone: zoneForLevel(level),
    reason,
    suppress,
    status: finding.status,
    clusterCount: report.clusterCount,
  };
}

// ─── Snapshot assembler (I/O) ────────────────────────────────────────────────

const SYMPTOM_BASELINE_TOPIC = 'symptoms';
const MAX_BASELINE_TEXT_CHARS = 4000;
const RECENT_DISCHARGE_DAYS = 7;

function safeParseCaseContext(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function caseContextToText(ctx: Record<string, unknown> | null): string {
  if (!ctx) return '';
  const parts: string[] = [];
  for (const key of ['diagnosis', 'backgroundInfo', 'socialContext', 'caseManagerNotes']) {
    const v = ctx[key];
    if (typeof v === 'string' && v.trim()) parts.push(v);
  }
  if (Array.isArray(ctx.keyConcerns)) {
    parts.push(ctx.keyConcerns.map((c) => String(c)).join(', '));
  }
  if (Array.isArray(ctx.recentHospitalizations)) {
    parts.push(
      ctx.recentHospitalizations
        .map((h) =>
          h && typeof h === 'object'
            ? String((h as Record<string, unknown>).reason || '')
            : String(h)
        )
        .join(', ')
    );
  }
  return parts.join('\n');
}

function latestTranscriptText(transcripts: Array<{ messages: unknown; updatedAt: Date | string }>): string {
  if (transcripts.length === 0) return '';
  const sorted = [...transcripts].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
  const messages = sorted[0]?.messages;
  if (!Array.isArray(messages)) return '';
  return messages
    .map((m) => {
      if (m && typeof m === 'object') {
        const rec = m as Record<string, unknown>;
        if (rec.role === 'user' && typeof rec.content === 'string') return rec.content;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Build a baseline snapshot from the chart + memory + last session. Never throws —
 * returns a best-effort snapshot (or null only if the patient cannot be loaded).
 */
export async function buildPatientBaselineSnapshot(
  patientId: string
): Promise<PatientBaselineSnapshot | null> {
  const [patient, topicStates, transcripts] = await Promise.all([
    patientRepository.findById(patientId).catch(() => undefined),
    patientMemoryV2Repository.findTopicStatesByPatientId(patientId).catch(() => []),
    transcriptRepository.findByPatientId(patientId).catch(() => []),
  ]);

  if (!patient) {
    logger.warn('Could not build baseline snapshot — patient not found', { patientId });
    return null;
  }

  const caseContext = safeParseCaseContext(patient.caseContext);

  const symptomBaselineSummary = topicStates
    .filter((s) => s.topic === SYMPTOM_BASELINE_TOPIC)
    .map((s) => [s.currentSummary, ...(s.currentBaselines || []), ...(s.relevantHistory || [])].join('\n'))
    .join('\n');
  const allTopicText = topicStates
    .map((s) =>
      [
        s.currentSummary,
        ...(s.keyFacts || []).map((fact) => `${fact.label}: ${fact.value}`),
        ...(s.currentBaselines || []),
        ...(s.activeBarriers || []),
      ].join('\n')
    )
    .join('\n');

  const baselineText = [
    caseContextToText(caseContext),
    symptomBaselineSummary,
    allTopicText,
    latestTranscriptText(transcripts as Array<{ messages: unknown; updatedAt: Date | string }>),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
    .slice(0, MAX_BASELINE_TEXT_CHARS);

  const baselineWeightLbs = patient.baselineWeightLbs
    ? parseFloat(patient.baselineWeightLbs as unknown as string)
    : null;

  let recentlyDischarged = false;
  if (patient.dischargeDate) {
    const days = (Date.now() - new Date(patient.dischargeDate).getTime()) / (1000 * 60 * 60 * 24);
    recentlyDischarged = days >= 0 && days <= RECENT_DISCHARGE_DAYS;
  }

  return {
    patientId,
    baselineText,
    baselineWeightLbs: baselineWeightLbs !== null && !Number.isNaN(baselineWeightLbs) ? baselineWeightLbs : null,
    diseasePhase: patient.diseasePhase ?? null,
    recentlyDischarged,
    builtAt: Date.now(),
  };
}
