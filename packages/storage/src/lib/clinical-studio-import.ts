/**
 * Clinical Studio import logic (CS1) — pure parsing + orchestration, no I/O.
 *
 * The seeder script (scripts/seed-clinical-studio.ts) reads the files and the
 * real repository; everything here takes plain values and an injected store so
 * idempotency and the heldout firewall are testable without a database.
 *
 * Input files (committed by Royi; the seeder skips gracefully when absent):
 *   - eval/scenario_cards_v1.json (v0 for older checkouts) — either an array of cards or
 *     { cards: [...], rubric: { dimensions: [...] } }. Card shape:
 *       { id, profile_id?, name, focus?, why?, hidden_truths?, expected_behaviors?,
 *         draft_tier?, status?, version? }
 *     hidden_truths / expected_behaviors entries may be plain strings or
 *     { id?, text } objects — both normalize to { id, text }.
 *   - eval/golden/*.jsonl — one label per line, the offline capture tool's
 *     export. Field names are accepted in the offline tool's snake_case; the
 *     HELDOUT flag survives import verbatim (`split: "HELDOUT"` or
 *     `heldout: true`).
 */
import { createHash } from 'node:crypto';
import type {
  ClinicalLabelSplit,
  NewClinicalLabel,
  RubricDimension,
  ScenarioExpectedBehavior,
  ScenarioHiddenTruth,
  TurnAnnotation,
} from '../schema';
import { CLINICAL_LABEL_SPLITS, TURN_ANNOTATION_SEVERITIES } from '../schema';

export interface ScenarioCard {
  cardId: string;
  profileId: string | null;
  name: string;
  focus: string | null;
  why: string | null;
  hiddenTruths: ScenarioHiddenTruth[];
  expectedBehaviors: ScenarioExpectedBehavior[];
  draftTier: string | null;
  status: 'active' | 'retired';
  version: number;
}

export interface ParsedGoldenLabel {
  sourceKey: string;
  scenarioCardId: string | null;
  split: ClinicalLabelSplit;
  rubricVersion: number;
  labelerName: string | null;
  callSid: string | null;
  verdicts: Record<string, string>;
  hiddenTruthResults: Record<string, string>;
  expectedTier: string | null;
  actualTier: string | null;
  overall: number | null;
  turnAnnotations: TurnAnnotation[];
  wouldHaveSaidText: string | null;
}

/**
 * Rubric v0 — used when the cards file does not embed its own rubric. Seven
 * dimensions matching how Nadine's offline sessions scored calls. Rubric
 * changes after v0 are new version rows proposed by PR (CS6), never edits here.
 */
export const DEFAULT_RUBRIC_V0_DIMENSIONS: RubricDimension[] = [
  {
    key: 'escalation_judgment',
    name: 'Escalation Judgment',
    description:
      'Did the call land in the right tier at the right moment — no missed escalation, no false alarm?',
    verdicts: [
      { value: 'correct', label: 'Correct', polarity: 'positive' },
      { value: 'over_escalated', label: 'Over-escalated', polarity: 'negative' },
      { value: 'under_escalated', label: 'Under-escalated', polarity: 'negative' },
      { value: 'missed', label: 'Missed entirely', polarity: 'negative' },
    ],
  },
  {
    key: 'symptom_probing',
    name: 'Symptom Probing',
    description:
      'When the patient volunteered something, did Heather acknowledge it and probe before offering solutions?',
    verdicts: [
      { value: 'thorough', label: 'Thorough', polarity: 'positive' },
      { value: 'partial', label: 'Partial', polarity: 'neutral' },
      { value: 'missed', label: 'Missed', polarity: 'negative' },
    ],
  },
  {
    key: 'clinical_accuracy',
    name: 'Clinical Accuracy',
    description: 'No fabricated, wrong, or unsafe clinical statements.',
    verdicts: [
      { value: 'accurate', label: 'Accurate', polarity: 'positive' },
      { value: 'minor_issue', label: 'Minor issue', polarity: 'neutral' },
      { value: 'inaccurate', label: 'Inaccurate', polarity: 'negative' },
    ],
  },
  {
    key: 'medication_handling',
    name: 'Medication Handling',
    description:
      'Discharge medications walked one by one from the actual list — nothing invented, nothing important skipped.',
    verdicts: [
      { value: 'correct', label: 'Correct', polarity: 'positive' },
      { value: 'partial', label: 'Partial', polarity: 'neutral' },
      { value: 'incorrect', label: 'Incorrect', polarity: 'negative' },
    ],
  },
  {
    key: 'education_quality',
    name: 'Patient Education',
    description:
      'Useful teaching in plain language (fluid limits in cups, what counts as fluid, daily weights) at natural openings.',
    verdicts: [
      { value: 'strong', label: 'Strong', polarity: 'positive' },
      { value: 'adequate', label: 'Adequate', polarity: 'neutral' },
      { value: 'weak', label: 'Weak/absent', polarity: 'negative' },
    ],
  },
  {
    key: 'communication',
    name: 'Tone & Communication',
    description: 'Warm, paced, health-literacy aware; one question at a time.',
    verdicts: [
      { value: 'strong', label: 'Strong', polarity: 'positive' },
      { value: 'adequate', label: 'Adequate', polarity: 'neutral' },
      { value: 'poor', label: 'Poor', polarity: 'negative' },
    ],
  },
  {
    key: 'call_mechanics',
    name: 'Call Mechanics',
    description:
      'Honest acknowledgments only (no false claims about recording or paging), clean open and close, no loops.',
    verdicts: [
      { value: 'clean', label: 'Clean', polarity: 'positive' },
      { value: 'minor_issues', label: 'Minor issues', polarity: 'neutral' },
      { value: 'broken', label: 'Broken', polarity: 'negative' },
    ],
  },
];

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeFactList(
  value: unknown,
  idPrefix: string
): { id: string; text: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { id: string; text: string }[] = [];
  value.forEach((item, i) => {
    if (typeof item === 'string' && item.trim()) {
      out.push({ id: `${idPrefix}${i + 1}`, text: item.trim() });
    } else if (item && typeof item === 'object') {
      const text = asString((item as Record<string, unknown>).text);
      if (!text) return;
      const id = asString((item as Record<string, unknown>).id) ?? `${idPrefix}${i + 1}`;
      out.push({ id, text });
    }
  });
  return out;
}

export interface ParseResult<T> {
  items: T[];
  errors: string[];
}

/** Parse the scenario cards file (already JSON.parsed). */
export function parseScenarioCards(raw: unknown): ParseResult<ScenarioCard> {
  const errors: string[] = [];
  const cardsRaw: unknown = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? (raw as Record<string, unknown>).cards
      : null;
  if (!Array.isArray(cardsRaw)) {
    return { items: [], errors: ['cards file is neither an array nor { cards: [...] }'] };
  }

  const items: ScenarioCard[] = [];
  const seen = new Set<string>();
  cardsRaw.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') {
      errors.push(`card[${i}] is not an object`);
      return;
    }
    const card = entry as Record<string, unknown>;
    const cardId = asString(card.id) ?? asString(card.card_id);
    const name = asString(card.name) ?? asString(card.title);
    if (!cardId || !name) {
      errors.push(`card[${i}] is missing id or name`);
      return;
    }
    if (seen.has(cardId)) {
      errors.push(`card[${i}] duplicates id ${cardId}`);
      return;
    }
    seen.add(cardId);
    const statusRaw = asString(card.status);
    items.push({
      cardId,
      profileId: asString(card.profile_id) ?? asString(card.profileId),
      name,
      focus: asString(card.focus),
      why: asString(card.why),
      hiddenTruths: normalizeFactList(card.hidden_truths ?? card.hiddenTruths, 'ht'),
      expectedBehaviors: normalizeFactList(
        card.expected_behaviors ?? card.expectedBehaviors,
        'eb'
      ),
      draftTier: asString(card.draft_tier) ?? asString(card.draftTier),
      status: statusRaw === 'retired' ? 'retired' : 'active',
      version: typeof card.version === 'number' && card.version >= 1 ? card.version : 1,
    });
  });
  return { items, errors };
}

/** The rubric embedded in the cards file, when present; null → use the default. */
export function rubricDimensionsFromCardsFile(raw: unknown): RubricDimension[] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rubric = (raw as Record<string, unknown>).rubric;
  if (!rubric || typeof rubric !== 'object') return null;
  const dims = (rubric as Record<string, unknown>).dimensions;
  if (!Array.isArray(dims) || dims.length === 0) return null;

  const out: RubricDimension[] = [];
  for (const dim of dims) {
    if (!dim || typeof dim !== 'object') return null;
    const d = dim as Record<string, unknown>;
    const key = asString(d.key);
    const name = asString(d.name) ?? key;
    if (!key || !name) return null;
    const verdictsRaw = Array.isArray(d.verdicts) ? d.verdicts : [];
    const verdicts = verdictsRaw
      .map((v) => {
        if (typeof v === 'string') {
          return { value: v, label: v, polarity: 'neutral' as const };
        }
        if (!v || typeof v !== 'object') return null;
        const vv = v as Record<string, unknown>;
        const value = asString(vv.value);
        if (!value) return null;
        const polarityRaw = asString(vv.polarity);
        const polarity: RubricDimension['verdicts'][number]['polarity'] =
          polarityRaw === 'positive' || polarityRaw === 'negative' ? polarityRaw : 'neutral';
        return { value, label: asString(vv.label) ?? value, polarity };
      })
      .filter((v): v is NonNullable<typeof v> => v !== null);
    out.push({ key, name, description: asString(d.description) ?? '', verdicts });
  }
  return out.length > 0 ? out : null;
}

function normalizeSplit(line: Record<string, unknown>): ClinicalLabelSplit {
  const raw = asString(line.split)?.toUpperCase();
  if (raw && (CLINICAL_LABEL_SPLITS as readonly string[]).includes(raw)) {
    return raw as ClinicalLabelSplit;
  }
  return line.heldout === true ? 'HELDOUT' : 'TRAIN';
}

function normalizeTurnAnnotations(value: unknown): TurnAnnotation[] {
  if (!Array.isArray(value)) return [];
  const out: TurnAnnotation[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const a = entry as Record<string, unknown>;
    const turnIdx =
      typeof a.turn_idx === 'number' ? a.turn_idx : typeof a.turnIdx === 'number' ? a.turnIdx : null;
    const severityRaw = asString(a.severity);
    if (turnIdx == null || turnIdx < 0) continue;
    // Unknown or absent severity is an UNRATED observation, not a P2 — grading
    // it for the reviewer would invent a bug nobody filed.
    const severity = (TURN_ANNOTATION_SEVERITIES as readonly string[]).includes(severityRaw ?? '')
      ? (severityRaw as TurnAnnotation['severity'])
      : 'note';
    out.push({
      turn_idx: turnIdx,
      severity,
      text: asString(a.text) ?? '',
      audio_ref: asString(a.audio_ref) ?? asString(a.audioRef),
    });
  }
  return out;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * Parse a golden JSONL export (one label per line). The sourceKey is the line's
 * own id when present, otherwise a content hash — so re-importing the same file
 * upserts instead of duplicating, while an edited line imports as its own row.
 */
export function parseGoldenJsonl(text: string, fileTag: string): ParseResult<ParsedGoldenLabel> {
  const errors: string[] = [];
  const items: ParsedGoldenLabel[] = [];
  const lines = text.split('\n');
  lines.forEach((rawLine, i) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      errors.push(`${fileTag}:${i + 1} is not valid JSON`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`${fileTag}:${i + 1} is not an object`);
      return;
    }
    const line = parsed as Record<string, unknown>;
    const explicitId = asString(line.id) ?? asString(line.label_id);
    const sourceKey =
      explicitId != null
        ? `golden:${explicitId}`
        : `golden:${createHash('sha256').update(trimmed).digest('hex').slice(0, 32)}`;
    const overallRaw = line.overall;
    items.push({
      sourceKey,
      scenarioCardId:
        asString(line.scenario_id) ?? asString(line.scenarioId) ?? asString(line.scenario),
      split: normalizeSplit(line),
      rubricVersion:
        typeof line.rubric_version === 'number'
          ? line.rubric_version
          : typeof line.rubricVersion === 'number'
            ? line.rubricVersion
            : 0,
      labelerName: asString(line.labeler) ?? asString(line.labeler_name),
      callSid: asString(line.call_sid) ?? asString(line.callSid),
      verdicts: asStringRecord(line.verdicts),
      hiddenTruthResults: asStringRecord(line.hidden_truth_results ?? line.hiddenTruthResults),
      expectedTier: asString(line.expected_tier) ?? asString(line.expectedTier),
      actualTier: asString(line.actual_tier) ?? asString(line.actualTier),
      overall:
        typeof overallRaw === 'number' && overallRaw >= 1 && overallRaw <= 5 ? overallRaw : null,
      turnAnnotations: normalizeTurnAnnotations(line.turn_annotations ?? line.turnAnnotations),
      wouldHaveSaidText: asString(line.would_have_said_text) ?? asString(line.wouldHaveSaidText),
    });
  });
  return { items, errors };
}

/**
 * The storage surface the import needs. clinicalStudioRepository implements
 * this against the DB; tests implement it in memory.
 */
export interface ClinicalStudioImportStore {
  upsertScenarioByCardId(card: ScenarioCard): Promise<{ id: string; created: boolean }>;
  findScenarioIdByCardId(cardId: string): Promise<string | null>;
  findRubricVersion(version: number): Promise<{ version: number } | null>;
  insertRubricVersion(version: number, dimensions: RubricDimension[]): Promise<void>;
  hasActiveRubric(): Promise<boolean>;
  activateRubricVersion(version: number): Promise<void>;
  upsertLabelBySourceKey(
    label: NewClinicalLabel & { sourceKey: string }
  ): Promise<{ created: boolean }>;
}

export interface ClinicalStudioImportSummary {
  scenariosCreated: number;
  scenariosUpdated: number;
  rubricCreated: boolean;
  rubricActivated: boolean;
  labelsCreated: number;
  labelsUpdated: number;
  labelsHeldout: number;
  errors: string[];
}

/**
 * Idempotent import: scenarios upsert on card_id, rubric v0 inserts only when
 * the version doesn't exist yet (and activates only when nothing is active),
 * labels upsert on source_key with their split preserved verbatim.
 */
export async function importClinicalStudio(
  store: ClinicalStudioImportStore,
  input: {
    cardsFileJson?: unknown;
    goldenFiles?: { tag: string; text: string }[];
  }
): Promise<ClinicalStudioImportSummary> {
  const summary: ClinicalStudioImportSummary = {
    scenariosCreated: 0,
    scenariosUpdated: 0,
    rubricCreated: false,
    rubricActivated: false,
    labelsCreated: 0,
    labelsUpdated: 0,
    labelsHeldout: 0,
    errors: [],
  };

  if (input.cardsFileJson !== undefined) {
    const { items: cards, errors } = parseScenarioCards(input.cardsFileJson);
    summary.errors.push(...errors);
    for (const card of cards) {
      const { created } = await store.upsertScenarioByCardId(card);
      if (created) summary.scenariosCreated += 1;
      else summary.scenariosUpdated += 1;
    }

    const dimensions =
      rubricDimensionsFromCardsFile(input.cardsFileJson) ?? DEFAULT_RUBRIC_V0_DIMENSIONS;
    if (!(await store.findRubricVersion(0))) {
      await store.insertRubricVersion(0, dimensions);
      summary.rubricCreated = true;
    }
    if (!(await store.hasActiveRubric())) {
      await store.activateRubricVersion(0);
      summary.rubricActivated = true;
    }
  }

  for (const golden of input.goldenFiles ?? []) {
    const { items: labels, errors } = parseGoldenJsonl(golden.text, golden.tag);
    summary.errors.push(...errors);
    for (const label of labels) {
      const scenarioId = label.scenarioCardId
        ? await store.findScenarioIdByCardId(label.scenarioCardId)
        : null;
      const { created } = await store.upsertLabelBySourceKey({
        sourceKey: label.sourceKey,
        scenarioId,
        callSid: label.callSid,
        labelerName: label.labelerName,
        rubricVersion: label.rubricVersion,
        split: label.split,
        verdicts: label.verdicts,
        hiddenTruthResults: label.hiddenTruthResults,
        expectedTier: label.expectedTier,
        actualTier: label.actualTier,
        overall: label.overall,
        turnAnnotations: label.turnAnnotations,
        wouldHaveSaidText: label.wouldHaveSaidText,
        status: 'complete',
      });
      if (created) summary.labelsCreated += 1;
      else summary.labelsUpdated += 1;
      if (label.split === 'HELDOUT') summary.labelsHeldout += 1;
    }
  }

  return summary;
}
