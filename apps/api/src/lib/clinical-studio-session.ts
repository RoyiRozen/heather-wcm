/**
 * Clinical Studio session mode, corpus stats, unified export, and the
 * failure→scenario shortcut (CS7) — pure assembly, storage injected by the
 * routes.
 */
import type {
  ClinicalLabel,
  ClinicalReviewCall,
  EvalScenario,
  NewEvalScenario,
} from '../../../../packages/storage/src/schema';
import type { JudgeAgreementReport } from './clinical-judge';

// ---------------------------------------------------------------------------
// (a) Session mode — an ordered queue with progress.
// ---------------------------------------------------------------------------

export interface SessionQueueEntry {
  scenarioId: string;
  cardId: string;
  name: string;
  reviewed: boolean;
}

export interface SessionQueue {
  entries: SessionQueueEntry[];
  reviewed: number;
  total: number;
  /** First unreviewed scenario — what "Start next" launches. */
  nextScenarioId: string | null;
}

/**
 * Ordered by card id (the seeded deck's own order: S01…S10), a scenario
 * counts as reviewed once ANY complete label exists for it.
 *
 * Pass only the labels belonging to ONE named session (0101) to get that
 * session's own progress; passing the whole corpus reproduces the old global
 * behaviour, which is what the pre-session fallback still wants.
 */
export function buildSessionQueue(
  scenarios: Array<Pick<EvalScenario, 'id' | 'cardId' | 'name'>>,
  completeLabels: Array<Pick<ClinicalLabel, 'scenarioId' | 'status'>>
): SessionQueue {
  const reviewedScenarioIds = new Set(
    completeLabels.filter((l) => l.status === 'complete' && l.scenarioId).map((l) => l.scenarioId)
  );
  const entries = [...scenarios]
    .sort((a, b) => a.cardId.localeCompare(b.cardId, undefined, { numeric: true }))
    .map((scenario) => ({
      scenarioId: scenario.id,
      cardId: scenario.cardId,
      name: scenario.name,
      reviewed: reviewedScenarioIds.has(scenario.id),
    }));
  const reviewed = entries.filter((e) => e.reviewed).length;
  return {
    entries,
    reviewed,
    total: entries.length,
    nextScenarioId: entries.find((e) => !e.reviewed)?.scenarioId ?? null,
  };
}

/**
 * One entry in the session switcher: enough to render a card without the
 * client fetching each session's queue separately.
 */
export interface StudioSessionSummary {
  id: string;
  name: string;
  note: string | null;
  status: 'active' | 'archived';
  reviewed: number;
  total: number;
  createdAt: string;
}

/**
 * A default name for a freshly opened session, so a clinician who just wants
 * to start reviewing never has to invent one. Dated, and disambiguated by how
 * many sessions they already opened today — "Aug 24 review", "Aug 24 review
 * (2)" — because two sittings in one day is exactly the case this feature
 * exists for.
 */
export function defaultSessionName(now: Date, existingNames: string[]): string {
  const base = `${now.toLocaleString('en-US', { month: 'short' })} ${now.getDate()} review`;
  if (!existingNames.includes(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base} (${n})`;
    if (!existingNames.includes(candidate)) return candidate;
  }
  return base;
}

// ---------------------------------------------------------------------------
// (b) Corpus stats — the numbers the "5,000–10,000 interactions" story sits on.
// ---------------------------------------------------------------------------

export interface StudioStats {
  labelsTotal: number;
  labelsComplete: number;
  exemplarTurns: number;
  callsReviewedThisMonth: number;
  lastAgreement: {
    judgeVersion: number;
    /** e.g. "escalation_judgment 94%, communication 81%" */
    summary: string;
  } | null;
}

export function buildStudioStats(input: {
  labels: Array<Pick<ClinicalLabel, 'status' | 'turnAnnotations' | 'updatedAt'>>;
  reviewCalls: Array<Pick<ClinicalReviewCall, 'status' | 'createdAt'>>;
  report: JudgeAgreementReport | null;
  now: Date;
}): StudioStats {
  const monthStart = new Date(input.now.getFullYear(), input.now.getMonth(), 1);
  return {
    labelsTotal: input.labels.length,
    labelsComplete: input.labels.filter((l) => l.status === 'complete').length,
    exemplarTurns: input.labels.reduce(
      (sum, l) => sum + (l.turnAnnotations ?? []).filter((a) => a.severity === 'exemplar').length,
      0
    ),
    callsReviewedThisMonth: input.labels.filter(
      (l) => l.status === 'complete' && new Date(l.updatedAt) >= monthStart
    ).length,
    lastAgreement: input.report
      ? {
          judgeVersion: input.report.judgeVersion,
          summary: Object.entries(input.report.perDimension)
            .filter(([, stats]) => stats.n > 0)
            .map(([dimension, stats]) => `${dimension} ${stats.agreementPct}%`)
            .join(', '),
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// (c) Unified JSONL export — exactly the schema the golden importer accepts,
// so studio-captured and offline-captured labels are ONE pipeline.
// ---------------------------------------------------------------------------

export interface ExportedLabelLine {
  id: string;
  scenario_id: string | null;
  split: 'TRAIN' | 'HELDOUT';
  rubric_version: number;
  labeler: string | null;
  call_sid: string | null;
  verdicts: Record<string, string>;
  hidden_truth_results: Record<string, string>;
  expected_tier: string | null;
  actual_tier: string | null;
  overall: number | null;
  turn_annotations: Array<{
    turn_idx: number;
    severity: string;
    text: string;
    audio_ref: string | null;
  }>;
  would_have_said_text: string | null;
}

export function labelToExportLine(
  label: ClinicalLabel,
  scenarioCardId: string | null,
  labelerName: string | null
): ExportedLabelLine {
  return {
    id: label.id,
    scenario_id: scenarioCardId,
    split: label.split,
    rubric_version: label.rubricVersion,
    labeler: label.labelerName ?? labelerName,
    call_sid: label.callSid ?? null,
    verdicts: label.verdicts ?? {},
    hidden_truth_results: label.hiddenTruthResults ?? {},
    expected_tier: label.expectedTier ?? null,
    actual_tier: label.actualTier ?? null,
    overall: label.overall ?? null,
    turn_annotations: (label.turnAnnotations ?? []).map((a) => ({
      turn_idx: a.turn_idx,
      severity: a.severity,
      text: a.text,
      audio_ref: a.audio_ref ?? null,
    })),
    would_have_said_text: label.wouldHaveSaidText ?? null,
  };
}

// ---------------------------------------------------------------------------
// (d) Failure → scenario draft (the 24-hour rule, automated).
// ---------------------------------------------------------------------------

export interface HeatherBugReport {
  severity: 'unsafe' | 'missed';
  text: string;
  turnIdx: number | null;
  turnText: string | null;
}

/**
 * A P0/P1 the reviewer files becomes a DRAFT scenario immediately: the failing
 * exchange is the planted fact, the expected behavior is the reviewer's words.
 * Drafts never appear in the live library (status 'draft'); promoting one to
 * 'active' is a human act, like everything else that changes what gets tested.
 */
export function buildFailureScenarioDraft(input: {
  report: HeatherBugReport;
  sourceScenario: Pick<EvalScenario, 'cardId' | 'profileId'>;
  reviewCallId: string;
  now: Date;
}): NewEvalScenario {
  const stamp = input.now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const summary = input.report.text.trim().slice(0, 160);
  return {
    cardId: `draft-${input.sourceScenario.cardId}-${stamp}`,
    profileId: input.sourceScenario.profileId,
    name: `[${input.report.severity}] ${summary.slice(0, 120) || 'Heather failure'}`,
    focus: `Regression of a ${input.report.severity} found in review`,
    why: `Filed from review call ${input.reviewCallId} (24-hour failure→scenario rule).`,
    hiddenTruths: input.report.turnText
      ? [{ id: 'ht1', text: `Reproduce the exchange: "${input.report.turnText.slice(0, 300)}"` }]
      : [],
    expectedBehaviors: [{ id: 'eb1', text: summary || 'Do not repeat the reported failure.' }],
    draftTier: null,
    status: 'draft',
    version: 1,
  };
}
