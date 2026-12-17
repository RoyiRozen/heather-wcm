/**
 * Tester workflow: the heart failure (HF) cases (Dec 16, 2026).
 *
 * Each HF case is one Clinical Studio HF profile (catalog.ts TESTER_HF_CASES).
 * Its papers are the profile's own discharge text, copied here byte for byte
 * (a test pins each copy equal to eval/profiles/hf_profiles_v1.json), so the
 * page and the chart need no file read. There is no PDF.
 *
 *   - `document` lays the text out for a phone screen, line by line; every
 *     string shown is a line of the text (a test pins that).
 *   - `parsed` is the rule-based parse Clinical Studio uses
 *     (parseDischargeSummaryText), plus the START / CONTINUE / STOP buckets
 *     read from the text's own headings, so a stopped medicine is never read
 *     as a current one.
 *   - No paper facts: HF prompts never read them.
 *
 * Pure: no I/O, no env reads; "now" is an argument.
 */
import { parseDischargeSummaryText, type DischargeSummaryParsed } from '../discharge-parser';
import { TESTER_HF_CASES, TESTER_HF_QUALITY, type TesterHfCaseKey } from './catalog';
import type { TesterCase, TesterCaseBlock, TesterCaseSummary, TesterMedicationAction } from './case';

/** Each profile's `Discharge_Instructions`, exactly as in eval/profiles/hf_profiles_v1.json. */
export const TESTER_HF_CASE_TEXTS: Record<TesterHfCaseKey, { profileId: string; rawText: string }> = {
  'hf.new_water_pill': {
    profileId: 'P051',
    rawText:
      'DISCHARGE SUMMARY\nDiagnosis: Acute on chronic heart failure with reduced ejection fraction (HFrEF, LVEF 35%)\nDischarge weight: 163.4 lbs\nMedications to START:\n- Furosemide 40mg once daily in the morning (water pill)\nMedications to CONTINUE:\n- Metoprolol succinate 50mg daily\n- Lisinopril 10mg daily\nFluid limit: 2 liters (about 8 cups) per day\nWeigh yourself every morning after using the bathroom, before breakfast.',
  },
  'hf.entresto_no_scale': {
    profileId: 'P052',
    rawText:
      'DISCHARGE SUMMARY\nDiagnosis: Acute decompensated heart failure (HFrEF, LVEF 28%)\nDischarge weight: 148.0 lbs\nMedications to START:\n- Sacubitril/valsartan (Entresto) 24/26mg twice daily — cardiology may adjust the dose at follow-up\nMedications to CONTINUE:\n- Furosemide 40mg twice daily (water pill)\n- Carvedilol 12.5mg twice daily\nMedications to STOP:\n- Lisinopril 10mg daily (replaced by Entresto)\nEquipment ordered for home delivery: bathroom scale, shower chair, walker\nFluid limit: 1.5 liters (about 6 cups) per day\nWeigh yourself every morning once the scale arrives.',
  },
};

export function isTesterHfCaseKey(key: string | null | undefined): key is TesterHfCaseKey {
  return Object.prototype.hasOwnProperty.call(TESTER_HF_CASE_TEXTS, String(key ?? ''));
}

const MED_HEADING_RE = /^Medications to (START|CONTINUE|STOP):$/;
const FACT_RE = /^([A-Z][A-Za-z ]{1,40}):\s+(.+)$/;

type MedicationBucket = 'start' | 'continue' | 'stop';

/** The papers' medicine lines, by the heading they sit under. */
export function hfMedicationBuckets(rawText: string): Record<MedicationBucket, string[]> {
  const buckets: Record<MedicationBucket, string[]> = { start: [], continue: [], stop: [] };
  let current: MedicationBucket | null = null;
  for (const line of rawText.split('\n').map((entry) => entry.trim())) {
    const heading = MED_HEADING_RE.exec(line);
    if (heading) {
      current = heading[1].toLowerCase() as MedicationBucket;
      continue;
    }
    if (current && line.startsWith('- ')) {
      buckets[current].push(line.slice(2).trim());
      continue;
    }
    current = null;
  }
  return buckets;
}

/** The papers laid out for a phone screen: one page, every string a line of the text. */
function hfDocumentBlocks(rawText: string): TesterCaseBlock[] {
  const lines = rawText.split('\n').map((line) => line.trim()).filter(Boolean);
  const blocks: TesterCaseBlock[] = [];
  let facts: Array<{ label: string; value: string }> = [];
  const flushFacts = () => {
    if (facts.length) blocks.push({ kind: 'facts', items: facts });
    facts = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (index === 0) {
      blocks.push({ kind: 'heading', text: line });
      continue;
    }
    if (MED_HEADING_RE.test(line)) {
      flushFacts();
      blocks.push({ kind: 'label', text: line });
      const items: string[] = [];
      while (index + 1 < lines.length && lines[index + 1].startsWith('- ')) {
        index += 1;
        items.push(lines[index].slice(2).trim());
      }
      blocks.push({ kind: 'bullets', items });
      continue;
    }
    const fact = FACT_RE.exec(line);
    if (fact) {
      facts.push({ label: fact[1], value: fact[2] });
      continue;
    }
    flushFacts();
    blocks.push({ kind: 'paragraph', text: line });
  }
  flushFacts();
  return blocks;
}

const ACTION_LABEL: Record<MedicationBucket, string> = { start: 'Start', continue: 'Keep taking', stop: 'Stop' };

function factValue(rawText: string, label: string): string | null {
  const line = rawText.split('\n').find((entry) => entry.startsWith(`${label}:`));
  return line ? line.slice(label.length + 1).trim() : null;
}

export function buildHfTesterCase(input: {
  caseKey: TesterHfCaseKey;
  firstName: string;
  lastName: string;
  patientName: string;
  visitDateIso: string;
  visitDate: Date;
}): TesterCase {
  const hf = TESTER_HF_CASES.find((entry) => entry.key === input.caseKey) ?? TESTER_HF_CASES[0];
  const { rawText } = TESTER_HF_CASE_TEXTS[hf.key];
  const buckets = hfMedicationBuckets(rawText);

  // The rule-based parse Clinical Studio uses, with the headings' buckets.
  const ruleParse = parseDischargeSummaryText(rawText);
  const parsed: DischargeSummaryParsed = {
    ...ruleParse,
    patientName: input.patientName,
    dischargeDate: input.visitDateIso,
    medications: [...buckets.start, ...buckets.continue],
    medicationsToStart: buckets.start,
    medicationsToContinue: buckets.continue,
    medicationsToChange: [],
    medicationsToStop: buckets.stop,
    rawText,
    extractedAt: input.visitDate.toISOString(),
  };

  const diagnosis = factValue(rawText, 'Diagnosis');
  const weight = factValue(rawText, 'Discharge weight');
  const otherLines = rawText
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index) => index > 0 && line && !MED_HEADING_RE.test(line) && !line.startsWith('- '))
    .filter((line) => !line.startsWith('Diagnosis:') && !line.startsWith('Discharge weight:'));

  const summary: TesterCaseSummary = {
    headline: 'Heart failure, going home from the hospital',
    story: `You are ${input.firstName}. You were in the hospital for heart failure and are going home today with the papers below.`,
    whatWasFound: [diagnosis, weight ? `Discharge weight: ${weight}` : null].filter((item): item is string => Boolean(item)),
    medicineChanges: (['start', 'continue', 'stop'] as const).flatMap((bucket) =>
      buckets[bucket].map((text) => ({ action: bucket as TesterMedicationAction, label: ACTION_LABEL[bucket], text }))
    ),
    followUps: [],
    warningSigns: [],
    homeCare: otherLines,
  };

  return {
    key: hf.key,
    program: 'hf',
    conditionLabel: hf.label,
    qualityLabel: TESTER_HF_QUALITY.label,
    edDiagnosis: null,
    hfProfileId: hf.profileId,
    patientName: input.patientName,
    visitDateIso: input.visitDateIso,
    pdfUrlPath: null,
    summary,
    document: { title: 'Discharge summary', pages: [{ number: 1, blocks: hfDocumentBlocks(rawText), footer: '' }] },
    rawText,
    parsed,
    paperFactCandidates: {},
  };
}
