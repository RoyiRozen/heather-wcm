/**
 * Pure parsers for the text versions of Brock's ED discharge files.
 *
 * Input is the committed .md/.csv produced by scripts/ed-knowledge/docx-to-md.py;
 * output is the structured bank in ./types.ts. No I/O, no clock, no model — the
 * same input always produces byte-identical output, which is what makes the
 * importer idempotent and lets a test pin the committed JSON against a fresh run.
 *
 * The parsers are strict about structure: a condition section that is missing,
 * or a red-flag concept that has no tier in the tier table, throws. A silently
 * dropped red flag is the failure this file exists to prevent.
 */
import {
  ED_KB_CONDITION_IDS,
  isEdKbConditionId as isEdKbConditionIdLocal,
  type EdKbConditionId,
  type EdTier,
  type KbCondition,
  type KbGlobal,
  type KbMedClass,
  type KbRedFlag,
  type KbReference,
  type KbRiskModifier,
  type KbText,
  type KbTimelineStep,
  type SourceRef,
} from './types';
import { saysCantKeepDown } from './text-match';

export const RED_FLAG_FILE = 'brock_rag/AI Agent Red Flag Symptom Recognition Guide.md';
export const DISCHARGE_FILE = 'brock_rag/Patient Discharge Instructions for AI Agent Training.md';
export const MED_CLASSES_FILE = 'brock_rag/Common Medication Classes by Condition.md';

/** Section number in all three files → condition id (the files share one order). */
const CONDITION_BY_NUMBER: Record<number, EdKbConditionId> = Object.fromEntries(
  ED_KB_CONDITION_IDS.map((id, i) => [i + 1, id])
) as Record<number, EdKbConditionId>;

// ─── Small text helpers ─────────────────────────────────────────────────────

const CITATION_RE = /\[(\d+)\]/g;

export function extractCitations(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(CITATION_RE)) out.add(Number(m[1]));
  return [...out].sort((a, b) => a - b);
}

export function stripCitations(text: string): string {
  return text.replace(CITATION_RE, '').replace(/\s+([.,;:])/g, '$1').replace(/\s{2,}/g, ' ').trim();
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
}

function src(file: string, section: string, text: string): SourceRef {
  return { file, section, citations: extractCitations(text) };
}

/** Ids must be unique inside a list; collisions get -2, -3 (deterministic). */
function uniqueIds<T extends { id: string }>(items: T[]): T[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const n = (seen.get(item.id) ?? 0) + 1;
    seen.set(item.id, n);
    return n === 1 ? item : { ...item, id: `${item.id}-${n}` };
  });
}

function kbText(idPrefix: string, file: string, section: string, raw: string): KbText {
  const text = stripCitations(raw);
  return { id: `${idPrefix}:${slugify(text)}`, text, source: src(file, section, raw) };
}

function isBullet(line: string): boolean {
  return line.startsWith('- ');
}

function bulletBody(line: string): string {
  return line.slice(2).trim();
}

/** "Label: body" → [label, body]; the label is short and has no sentence stop. */
export function splitLabel(body: string): [string | null, string] {
  const idx = body.indexOf(':');
  if (idx <= 0 || idx > 90) return [null, body];
  const label = body.slice(0, idx).trim();
  if (/[.!?]/.test(label.replace(/\(.*?\)/g, ''))) return [null, body];
  return [label, body.slice(idx + 1).trim()];
}

/** Split a red-flag body into patient-describable phrases. */
export function splitPhrases(body: string): string[] {
  return stripCitations(body)
    .split(/;\s*/)
    .map((p) => p.replace(/^(or|and)\s+/i, '').replace(/[.]$/, '').trim())
    .filter((p) => p.length > 0);
}

/** Split a whole file into condition sections by the "N. Name" header lines. */
export function splitConditionSections(
  md: string,
  stopHeadings: string[]
): Map<number, { title: string; lines: string[] }> {
  const lines = md.split('\n').map((l) => l.trimEnd());
  const out = new Map<number, { title: string; lines: string[] }>();
  let current: { title: string; lines: string[] } | null = null;
  for (const line of lines) {
    const header = /^(\d{1,2})\. (.+)$/.exec(line);
    if (header && Number(header[1]) >= 1 && Number(header[1]) <= 11 && !isBullet(line)) {
      const n = Number(header[1]);
      if (!out.has(n)) {
        current = { title: header[2].trim(), lines: [] };
        out.set(n, current);
        continue;
      }
    }
    if (stopHeadings.includes(line.trim())) {
      current = null;
      continue;
    }
    if (current && line.trim()) current.lines.push(line.trim());
  }
  return out;
}

/** Lines between `start` (exclusive) and the first of `ends` (exclusive). */
function sliceBetween(lines: string[], start: string, ends: string[]): string[] {
  const i = lines.indexOf(start);
  if (i < 0) return [];
  const rest = lines.slice(i + 1);
  const j = rest.findIndex((l) => ends.includes(l));
  return j < 0 ? rest : rest.slice(0, j);
}

/** Reference list = bullets after a "References" line; "(continued)" is a docx artifact. */
export function parseReferences(md: string, file: string): KbReference[] {
  const lines = md.split('\n').map((l) => l.trim());
  const i = lines.lastIndexOf('References');
  if (i < 0) return [];
  return lines
    .slice(i + 1)
    .filter((l) => isBullet(l) && bulletBody(l) !== '(continued)')
    .map((l, idx) => ({ file, number: idx + 1, text: bulletBody(l) }));
}

// ─── Tier table (hand-authored, reviewed by Brock) ──────────────────────────

export interface TierTableEntry {
  tier: 'RED' | 'YELLOW';
  rationale: string;
  /**
   * Phrases inside a YELLOW concept that are RED on their own (e.g. "patches of
   * blackened skin" inside cellulitis "tissue necrosis / abscess"). Each must
   * match one of the concept's parsed phrases exactly, or the import throws.
   */
  redPhrases?: string[];
  /** Cross-cutting only: conditions this flag does not apply to (their own RED concepts decide). */
  exemptFor?: string[];
}

export interface TierTable {
  version: string;
  /** conditionId → red-flag concept label (exact, as in the guide) → tier. */
  conditions: Record<string, Record<string, TierTableEntry>>;
  crossCutting: Record<string, TierTableEntry>;
}

// ─── Red Flag Symptom Recognition Guide ─────────────────────────────────────

const RF_SECTION_START = 'Red Flag Key Terms, Phrases, and Concepts';
const RF_QUESTIONS = 'Assessment Questions';

/** Labels in the red-flag list that are not red flags. */
const REASSURING_LABEL = /^Reassuring but non-exclusionary features/i;
const TRIGGER_911_LABEL = /^911-level triggers$/i;
const CALIBRATION_LABEL = /^Agent calibration note$/i;
const RISK_CONTEXT_LABEL = /^High-risk (contexts|patients|populations)$|\(high-risk patient\)$/i;

export interface ParsedRedFlagCondition {
  number: number;
  title: string;
  redFlags: KbRedFlag[];
  emergencyTriggers: KbText[];
  reassuring: KbText[];
  riskContexts: KbText[];
  calibrationNotes: KbText[];
  assessmentQuestions: KbText[];
}

export function parseRedFlagGuide(
  md: string,
  tiers: TierTable
): { conditions: ParsedRedFlagCondition[]; global: Pick<KbGlobal, 'tierDefinitions' | 'crossCuttingRedFlags' | 'contextualRiskModifiers'> } {
  const sections = splitConditionSections(md, ['Agent Implementation Considerations']);
  const conditions: ParsedRedFlagCondition[] = [];

  for (const [number, { title, lines }] of [...sections.entries()].sort((a, b) => a[0] - b[0])) {
    const conditionId = CONDITION_BY_NUMBER[number];
    const section = `${number}. ${title}`;
    const tierRows = tiers.conditions[conditionId];
    if (!tierRows) throw new Error(`tier table has no entry for condition ${conditionId}`);

    const flagLines = sliceBetween(lines, RF_SECTION_START, [RF_QUESTIONS]);
    const questionLines = sliceBetween(lines, RF_QUESTIONS, []);
    const redFlags: KbRedFlag[] = [];
    const emergencyTriggers: KbText[] = [];
    const reassuring: KbText[] = [];
    const riskContexts: KbText[] = [];
    const calibrationNotes: KbText[] = [];
    let group: string | null = null;

    for (const line of flagLines) {
      if (!isBullet(line)) {
        // Sub-group headings ("Asthma-specific red flags:"); prose intros are skipped.
        const g = /^(.{3,60}) red flags:$/i.exec(line);
        if (g) group = g[1].trim();
        continue;
      }
      const body = bulletBody(line);
      let [label, rest] = splitLabel(body);
      if (label === null) {
        // Unlabeled bullet: the concept is the text before the first ';', cut at an
        // em dash only when that dash is not inside a parenthetical.
        let head = stripCitations(body).split(';')[0].trim();
        const dash = head.indexOf(' — ');
        if (dash > 0) {
          const before = head.slice(0, dash);
          if ((before.match(/\(/g) ?? []).length === (before.match(/\)/g) ?? []).length) head = before.trim();
        }
        label = head;
        rest = body;
      }
      const id = `edkb:${conditionId}`;
      if (REASSURING_LABEL.test(label)) {
        reassuring.push(kbText(`${id}:reassuring`, RED_FLAG_FILE, section, rest));
      } else if (TRIGGER_911_LABEL.test(label)) {
        // "…gray, clammy skin. The agent must never reassure…": trailing sentences
        // are agent rules, not triggers.
        const [triggerText, ...rules] = rest.split(/\.\s+(?=[A-Z])/);
        for (const rule of rules) calibrationNotes.push(kbText(`${id}:calibration`, RED_FLAG_FILE, section, rule));
        for (const phrase of splitPhrases(triggerText)) {
          emergencyTriggers.push({
            id: `${id}:emergency:${slugify(phrase)}`,
            text: phrase,
            source: src(RED_FLAG_FILE, section, triggerText),
          });
        }
      } else if (CALIBRATION_LABEL.test(label)) {
        calibrationNotes.push(kbText(`${id}:calibration`, RED_FLAG_FILE, section, rest));
      } else if (RISK_CONTEXT_LABEL.test(label)) {
        riskContexts.push(kbText(`${id}:risk-context`, RED_FLAG_FILE, section, rest));
      } else {
        const concept = group ? `${group}: ${label}` : label;
        const tier = tierRows[concept];
        if (!tier) {
          throw new Error(
            `tier table has no tier for ${conditionId} red flag "${concept}" — add it to clinical/ed_red_flag_tiers.v1.json`
          );
        }
        const patientPhrases = splitPhrases(rest);
        const redPhrases = tier.redPhrases ?? [];
        const missing = redPhrases.filter((p) => !patientPhrases.includes(p));
        if (missing.length) {
          throw new Error(`tier table redPhrases for ${conditionId} "${concept}" not in the guide: ${missing.join(' | ')}`);
        }
        redFlags.push({
          id: `${id}:red-flag:${slugify(concept)}`,
          concept,
          patientPhrases,
          tier: tier.tier,
          ...(redPhrases.length ? { redPhrases } : {}),
          tierRationale: tier.rationale,
          source: src(RED_FLAG_FILE, section, rest),
        });
      }
    }

    const known = new Set(redFlags.map((f) => f.concept));
    const stale = Object.keys(tierRows).filter((k) => !known.has(k));
    if (stale.length) {
      throw new Error(`tier table names ${conditionId} concepts not in the guide: ${stale.join(' | ')}`);
    }

    conditions.push({
      number,
      title,
      redFlags: uniqueIds(redFlags),
      emergencyTriggers: uniqueIds(emergencyTriggers),
      reassuring: uniqueIds(reassuring),
      riskContexts: uniqueIds(riskContexts),
      calibrationNotes: uniqueIds(calibrationNotes),
      assessmentQuestions: uniqueIds(
        questionLines
          .filter(isBullet)
          .map((l) => kbText(`edkb:${conditionId}:question`, RED_FLAG_FILE, section, bulletBody(l)))
      ),
    });
  }

  return { conditions, global: parseRedFlagGlobal(md, tiers) };
}

function parseRedFlagGlobal(
  md: string,
  tiers: TierTable
): Pick<KbGlobal, 'tierDefinitions' | 'crossCuttingRedFlags' | 'contextualRiskModifiers'> {
  const lines = md.split('\n').map((l) => l.trim()).filter(Boolean);

  const tierDefinitions: KbGlobal['tierDefinitions'] = [];
  for (const line of sliceBetween(lines, 'Escalation Logic', ['Cross-Cutting Red Flags (Applicable Across All Conditions)'])) {
    const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
    if (cells.length !== 3 || cells[0] === 'Tier' || /^-+$/.test(cells[0])) continue;
    const tier = /^(Green|Yellow|Red)/.exec(cells[0])?.[1].toUpperCase() as EdTier | undefined;
    if (!tier) continue;
    tierDefinitions.push({ tier, action: cells[1], trigger: cells[2], source: src(RED_FLAG_FILE, 'Escalation Logic', line) });
  }

  const section = 'Cross-Cutting Red Flags (Applicable Across All Conditions)';
  const crossCuttingRedFlags: KbRedFlag[] = sliceBetween(lines, section, ['Contextual Modifiers'])
    .filter(isBullet)
    .map((l) => {
      const concept = stripCitations(bulletBody(l));
      const tier = tiers.crossCutting[concept];
      if (!tier) throw new Error(`tier table has no cross-cutting tier for "${concept}"`);
      return {
        id: `edkb:global:cross-cutting:${slugify(concept)}`,
        concept,
        // "Inability to keep medications or fluids down" is one idea: split at "or"
        // it left "fluids down", which matched any mention of fluids (Nov 9, 2026).
        patientPhrases: saysCantKeepDown(concept)
          ? [concept]
          : concept.split(/,\s*|\s+or\s+/).map((p) => p.trim()).filter(Boolean),
        tier: tier.tier,
        tierRationale: tier.rationale,
        ...(tier.exemptFor?.length ? { exemptFor: tier.exemptFor.filter(isEdKbConditionIdLocal) } : {}),
        source: src(RED_FLAG_FILE, section, bulletBody(l)),
      };
    });

  const contextualRiskModifiers: KbRiskModifier[] = sliceBetween(lines, 'Contextual Modifiers', ['References'])
    .filter(isBullet)
    .map((l) => {
      const [label, rest] = splitLabel(bulletBody(l));
      const name = label ?? stripCitations(bulletBody(l));
      return {
        id: `edkb:global:risk-modifier:${slugify(name)}`,
        label: name,
        text: stripCitations(rest),
        source: src(RED_FLAG_FILE, 'Contextual Modifiers', bulletBody(l)),
      };
    });

  return { tierDefinitions, crossCuttingRedFlags: uniqueIds(crossCuttingRedFlags), contextualRiskModifiers };
}

// ─── Patient Discharge Instructions for AI Agent Training ───────────────────

type DischargeBucket =
  | 'explanation'
  | 'expected'
  | 'onTrack'
  | 'concerning'
  | 'returnPrecautions'
  | 'emergency'
  | 'homeCare';

export interface ParsedDischargeCondition {
  number: number;
  title: string;
  plainExplanation: KbText;
  expectedSummary: KbText[];
  timeline: KbTimelineStep[];
  onTrackSigns: KbText[];
  concerningSigns: KbText[];
  returnPrecautions: KbText[];
  warningSigns911: KbText[];
  homeCareActions: KbText[];
}

/** Classify a subsection heading line of the discharge file. */
function dischargeHeadingBucket(line: string): DischargeBucket | null {
  if (isBullet(line) || line.startsWith('|') || line.length > 80 || /[.]$/.test(line)) return null;
  if (/^What (Is|Does|Happened)/.test(line)) return 'explanation';
  if (/Expect/.test(line)) return 'expected';
  if (/(On Track|Getting Worse|Getting Infected)/i.test(line)) return 'returnPrecautions';
  if (/^What to Do/.test(line)) return 'homeCare';
  return null;
}

/** An intro line inside a signs section ("Contact your doctor if:[49]") picks the bucket. */
function introBucket(line: string): DischargeBucket | null {
  const l = stripCitations(line);
  if (!/:$/.test(l)) return null;
  if (/call 911/i.test(l)) return 'emergency';
  if (/^Contact your doctor if/i.test(l)) return 'concerning';
  if (/concerning signs include/i.test(l)) return 'concerning';
  return 'returnPrecautions';
}

/** Labeled bullets in the chest-pain / abdominal-pain signs lists. */
function labeledSignBucket(label: string): DischargeBucket | null {
  if (/^(Good signs|On track)$/i.test(label)) return 'onTrack';
  if (/^Concerning signs/i.test(label)) return 'concerning';
  if (/^Warning signs/i.test(label)) return 'emergency';
  if (/^Getting worse/i.test(label)) return 'returnPrecautions';
  return null;
}

export function parseDischargeInstructions(md: string): {
  conditions: ParsedDischargeCondition[];
  global: Pick<KbGlobal, 'universalMedicationAdvice' | 'universalFollowUpGuidance' | 'call911AnyCondition'>;
} {
  const sections = splitConditionSections(md, ['Cross-Cutting Guidance for All Conditions']);
  const conditions: ParsedDischargeCondition[] = [];

  for (const [number, { title, lines }] of [...sections.entries()].sort((a, b) => a[0] - b[0])) {
    const conditionId = CONDITION_BY_NUMBER[number];
    const section = `${number}. ${title}`;
    const p = `edkb:${conditionId}`;
    const buckets: Record<DischargeBucket, KbText[]> = {
      explanation: [], expected: [], onTrack: [], concerning: [], returnPrecautions: [], emergency: [], homeCare: [],
    };
    const timeline: KbTimelineStep[] = [];
    let heading: DischargeBucket | null = null;
    let listBucket: DischargeBucket | null = null;

    for (const line of lines) {
      const h = dischargeHeadingBucket(line);
      if (h) {
        heading = h;
        listBucket = null;
        continue;
      }
      if (!heading) continue;

      if (line.startsWith('|')) {
        const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
        if (cells.length < 2 || /^-+$/.test(cells[0]) || /^(Timeframe|Phase)$/i.test(cells[0])) continue;
        const expect = stripCitations(cells[cells.length - 1]);
        const when = cells.slice(0, -1).join(' — ');
        timeline.push({ when, expect });
        continue;
      }

      if (heading === 'returnPrecautions') {
        const intro = introBucket(line);
        if (intro && !isBullet(line)) {
          listBucket = intro;
          continue;
        }
        if (isBullet(line)) {
          const body = bulletBody(line);
          const [label, rest] = splitLabel(body);
          const labeled = label ? labeledSignBucket(label) : null;
          if (labeled) {
            for (const phrase of splitPhrases(rest)) {
              buckets[labeled].push({ id: `${p}:${labeled}:${slugify(phrase)}`, text: phrase, source: src(DISCHARGE_FILE, section, rest) });
            }
            continue;
          }
          const bucket = listBucket ?? 'returnPrecautions';
          buckets[bucket].push(kbText(`${p}:${bucket}`, DISCHARGE_FILE, section, body));
          continue;
        }
        // Laceration: a prose lead ("The earliest sign of infection is…") precedes the intro.
        if (/earliest sign of infection/i.test(line)) {
          buckets.concerning.push(kbText(`${p}:concerning`, DISCHARGE_FILE, section, line.replace(/Other concerning signs include:.*$/, '')));
          listBucket = 'concerning';
        }
        continue;
      }

      const body = isBullet(line) ? bulletBody(line) : line;
      // Timeline prose ending in ":" (e.g. "A general recovery timeline:") is a lead-in, not content.
      if (!isBullet(line) && /:(\[\d+\])*$/.test(line) && heading === 'expected') continue;
      buckets[heading].push(kbText(`${p}:${heading}`, DISCHARGE_FILE, section, body));
    }

    if (!buckets.explanation.length) throw new Error(`discharge file: ${conditionId} has no plain explanation`);
    conditions.push({
      number,
      title,
      plainExplanation: {
        id: `${p}:explanation`,
        text: buckets.explanation.map((t) => t.text).join(' '),
        source: {
          file: DISCHARGE_FILE,
          section,
          citations: [...new Set(buckets.explanation.flatMap((t) => t.source.citations))].sort((a, b) => a - b),
        },
      },
      expectedSummary: uniqueIds(buckets.expected),
      timeline,
      onTrackSigns: uniqueIds(buckets.onTrack),
      concerningSigns: uniqueIds(buckets.concerning),
      returnPrecautions: uniqueIds(buckets.returnPrecautions),
      warningSigns911: uniqueIds(buckets.emergency),
      homeCareActions: uniqueIds(buckets.homeCare),
    });
  }

  const lines = md.split('\n').map((l) => l.trim()).filter(Boolean);
  const bullets = (start: string, ends: string[], prefix: string, section: string) =>
    uniqueIds(sliceBetween(lines, start, ends).filter(isBullet).map((l) => kbText(prefix, DISCHARGE_FILE, section, bulletBody(l))));

  return {
    conditions,
    global: {
      universalMedicationAdvice: bullets('Universal Medication Advice', ['Universal Follow-Up Guidance'], 'edkb:global:med-advice', 'Universal Medication Advice'),
      universalFollowUpGuidance: bullets('Universal Follow-Up Guidance', ['When to Call 911 (Any Condition)'], 'edkb:global:follow-up', 'Universal Follow-Up Guidance'),
      call911AnyCondition: bullets('When to Call 911 (Any Condition)', ['References'], 'edkb:global:call-911', 'When to Call 911 (Any Condition)'),
    },
  };
}

// ─── Common Medication Classes by Condition ─────────────────────────────────

export function parseMedicationClasses(md: string): {
  byNumber: Map<number, KbMedClass[]>;
  medicationAgentRules: KbText[];
} {
  const sections = splitConditionSections(md, ['Agent Implementation Notes']);
  const byNumber = new Map<number, KbMedClass[]>();
  for (const [number, { title, lines }] of sections) {
    const conditionId = CONDITION_BY_NUMBER[number];
    const section = `${number}. ${title}`;
    let group: string | null = null;
    const classes: KbMedClass[] = [];
    for (const line of lines) {
      if (!line.startsWith('|')) {
        if (/^(Asthma|COPD) Exacerbation$/.test(line)) group = line.replace(/ Exacerbation$/, '');
        continue;
      }
      const cells = line.split('|').map((c) => c.trim()).slice(1, -1);
      if (cells.length !== 4 || cells[0] === '#' || /^-+$/.test(cells[0])) continue;
      const className = stripCitations(cells[1]);
      const label = group ? `${group}: ${className}` : className;
      classes.push({
        id: `edkb:${conditionId}:med-class:${slugify(label)}`,
        className: label,
        representativeAgents: stripCitations(cells[2]),
        role: stripCitations(cells[3]),
        source: src(MED_CLASSES_FILE, section, line),
      });
    }
    byNumber.set(number, uniqueIds(classes));
  }

  const lines = md.split('\n').map((l) => l.trim()).filter(Boolean);
  const rules = sliceBetween(lines, 'Agent Implementation Notes', ['References'])
    .filter(isBullet)
    .map((l) => kbText('edkb:global:med-rule', MED_CLASSES_FILE, 'Agent Implementation Notes', bulletBody(l)));
  return { byNumber, medicationAgentRules: uniqueIds(rules) };
}

// ─── Assemble ───────────────────────────────────────────────────────────────

export const CONDITION_NAMES: Record<EdKbConditionId, string> = {
  low_risk_chest_pain: 'Low-risk chest pain with a negative cardiac work-up',
  abdominal_pain: 'Abdominal pain',
  pneumonia: 'Pneumonia',
  uri: 'Upper respiratory infection (URI)',
  uti: 'Urinary tract infection (UTI)',
  pyelonephritis: 'Pyelonephritis (kidney infection)',
  cellulitis: 'Cellulitis',
  laceration_repair: 'Laceration repair',
  asthma_copd: 'Asthma or COPD exacerbation',
  gi_illness: 'GI illness (nausea, vomiting, diarrhea)',
  dehydration: 'Dehydration',
};

export function assembleConditions(input: {
  version: string;
  reviewedBy: string;
  redFlag: ReturnType<typeof parseRedFlagGuide>;
  discharge: ReturnType<typeof parseDischargeInstructions>;
  medClasses: ReturnType<typeof parseMedicationClasses>;
}): { conditions: KbCondition[]; global: KbGlobal } {
  const conditions = ED_KB_CONDITION_IDS.map((id, i): KbCondition => {
    const n = i + 1;
    const rf = input.redFlag.conditions.find((c) => c.number === n);
    const dc = input.discharge.conditions.find((c) => c.number === n);
    const mc = input.medClasses.byNumber.get(n);
    if (!rf) throw new Error(`red-flag guide has no section ${n} (${id})`);
    if (!dc) throw new Error(`discharge file has no section ${n} (${id})`);
    if (!mc) throw new Error(`medication-classes file has no section ${n} (${id})`);
    return {
      id,
      name: CONDITION_NAMES[id],
      version: input.version,
      sourceFiles: [RED_FLAG_FILE, DISCHARGE_FILE, MED_CLASSES_FILE],
      plainExplanation: dc.plainExplanation,
      expectedCourse: { summary: dc.expectedSummary, timeline: dc.timeline },
      onTrackSigns: dc.onTrackSigns,
      concerningSigns: dc.concerningSigns,
      returnPrecautions: dc.returnPrecautions,
      homeCareActions: dc.homeCareActions,
      redFlags: rf.redFlags,
      // The guide's 911-level list plus the discharge file's explicit "call 911" warning signs.
      emergencyTriggers: uniqueIds([...rf.emergencyTriggers, ...dc.warningSigns911]),
      reassuringButNotExclusionary: rf.reassuring,
      riskContexts: rf.riskContexts,
      calibrationNotes: rf.calibrationNotes,
      assessmentQuestions: rf.assessmentQuestions,
      commonMedClasses: mc,
      reviewedBy: input.reviewedBy,
      edClinicianReview: 'pending',
    };
  });
  return {
    conditions,
    global: {
      ...input.redFlag.global,
      ...input.discharge.global,
      medicationAgentRules: input.medClasses.medicationAgentRules,
    },
  };
}
