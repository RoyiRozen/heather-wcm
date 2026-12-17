/**
 * Tester workflow (FEATURE_TESTER_WORKFLOW): the case a tester plays.
 *
 * Dec 2, 2026: 15 cases (five conditions x High / Average / Poor quality
 * papers, catalog.ts), the tester picks one. Each case's source is ONE file:
 * the discharge PDF the tester opens (apps/dashboard/frontend/public/tester/
 * cases/<condition>-<quality>.pdf; fictional patients and clinicians). The
 * papers carry no patient name and no dates, so every tester of a case gets
 * the same papers.
 *
 *   - `rawText` is that PDF's own text, extracted the way an uploaded
 *     discharge PDF is (case-text.generated.ts, written by
 *     `npm run tester:case-text`; a test pins it equal to a fresh extraction).
 *   - `document` is the same content laid out for a phone screen, read by
 *     avs.ts. A test pins every string in it to the PDF's text.
 *   - `parsed` is the structured read the chart write takes, built here from
 *     the PDF's own sentences (instead of read by a model) so sign-up needs no
 *     model call. Only the chart's medicine lines are written here
 *     (CHART_LINES: name, dose and directions within the 50-character column).
 *   - `paperFactCandidates` are NOT stored as is: the caller runs them through
 *     the real page check (`verifyPaperFacts`) and stores only what it keeps.
 *
 * Pure: no I/O, no env reads; "now" is an argument.
 */
import type { DischargeSummaryParsed, StructuredFollowUp } from '../discharge-parser';
import { readAvs, type AvsDocument, type AvsMedication } from './avs';
import { DEFAULT_TESTER_CASE_KEY, testerCaseEntry, type TesterCaseKey, type TesterEdCaseKey, type TesterProgram } from './catalog';
import { TESTER_CASE_TEXTS } from './case-text.generated';
import { buildHfTesterCase, isTesterHfCaseKey } from './hf-case';

/** @deprecated The single case before Dec 2, 2026; kept for stored sessions (it plays chest_pain.high). */
export { LEGACY_TESTER_CASE_KEY as TESTER_CASE_KEY } from './catalog';
export const TESTER_CASE_TIME_ZONE = 'America/New_York';

/** 'stop' only on HF papers (Dec 16, 2026). */
export type TesterMedicationAction = 'start' | 'continue' | 'stop';

export interface TesterCaseMedication extends AvsMedication {
  /** The whole printed sentence the page check can keep as the paper-fact directions, if any. */
  paperInstructions?: string;
  /** The line the chart's medicine list carries: name, dose, directions within 50 characters. */
  chartLine: string;
}

export type TesterCaseBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'subheading'; text: string }
  | { kind: 'label'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'checklist'; items: string[] }
  | { kind: 'changes'; groups: Array<{ label: string; items: string[] }>; footer: string }
  | { kind: 'place'; title: string; note: string; lines: string[] }
  | { kind: 'facts'; items: Array<{ label: string; value: string }> }
  | { kind: 'medications'; label: string; medications: TesterCaseMedication[] }
  | { kind: 'contacts'; groups: Array<{ label: string; items: string[] }> };

export interface TesterCasePage {
  number: number;
  blocks: TesterCaseBlock[];
  footer: string;
}

export interface TesterCaseSummary {
  headline: string;
  story: string;
  whatWasFound: string[];
  medicineChanges: Array<{ action: TesterMedicationAction; label: string; text: string }>;
  followUps: string[];
  warningSigns: string[];
  /** HF only: the papers' other lines (fluid limit, weighing, equipment). */
  homeCare?: string[];
}

export interface TesterCase {
  key: TesterCaseKey;
  program: TesterProgram;
  conditionLabel: string;
  qualityLabel: string;
  /** patients.ed_diagnosis: the keyed ED module, or null (the papers' diagnosis is used). */
  edDiagnosis: string | null;
  /** HF only: the Clinical Studio profile the case is built from. */
  hfProfileId?: string;
  patientName: string;
  visitDateIso: string;
  /** The exact PDF; HF cases have none. */
  pdfUrlPath: string | null;
  summary: TesterCaseSummary;
  document: { title: string; pages: TesterCasePage[] };
  rawText: string;
  parsed: DischargeSummaryParsed;
  paperFactCandidates: Record<string, unknown>;
}

export interface TesterCaseInput {
  /** The case to build; a stored legacy or unknown key plays the default case. */
  caseKey?: string | null;
  firstName: string;
  lastName?: string | null;
  /** The visit (discharge) moment; the day is read in the case time zone. */
  visitDate: Date;
}

// ---------------------------------------------------------------------------
// The chart's medicine lines (the only text here not copied from a PDF)
// ---------------------------------------------------------------------------

/**
 * Every medicine any tester PDF lists. The directions part must parse to at
 * most 50 characters (the medications.frequency column); a test pins it. A
 * PDF naming a medicine missing here fails the case build (and its test).
 */
const CHART_LINES: Record<string, string> = {
  acetaminophen: 'acetaminophen (Tylenol) 325 mg, 2 tablets every 6 hours as needed for up to 2 days',
  amlodipine: 'amlodipine (Norvasc) 5 mg by mouth daily',
  atorvastatin: 'atorvastatin (Lipitor) 20 mg by mouth daily',
  ondansetron: 'ondansetron (Zofran-ODT) 4 mg, 1 tablet on the tongue every 8 hours as needed',
  loratadine: 'loratadine (Claritin) 10 mg by mouth daily as needed',
};

// ---------------------------------------------------------------------------
// Reading sentences out of the papers
// ---------------------------------------------------------------------------

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

function sentences(text: string): string[] {
  return squash(text)
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

const WARNING_RE = /^(Call 911|Come back|Return (to|for)|Go to the ED|Stop and seek care|Seek (immediate|emergency|urgent))/i;
const FOLLOW_UP_RE = /\b(PCP|primary care|follow up|follow-up|repeat examination|reassessment)\b/i;

/** Warning sentences; "Do not drive yourself." stays with the 911 sentence before it. */
function warningSentences(text: string): string[] {
  const out: string[] = [];
  for (const sentence of sentences(text)) {
    if (WARNING_RE.test(sentence)) out.push(sentence);
    else if (/^Do not drive yourself\.$/.test(sentence) && out.length && /^Call 911/.test(out[out.length - 1])) {
      out[out.length - 1] = `${out[out.length - 1]} ${sentence}`;
    }
  }
  return out;
}

function isWarningPart(sentence: string): boolean {
  return WARNING_RE.test(sentence) || /^Do not drive yourself\.$/.test(sentence);
}

function unique(lines: string[]): string[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    const key = squash(line).toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** True when the phrase sits within one printed line of the PDF (what the page check can keep). */
function onOneLine(rawText: string, phrase: string): boolean {
  return rawText.split('\n').some((line) => line.includes(phrase));
}

function titleCase(word: string): string {
  return word
    .toLowerCase()
    .split('-')
    .map((part) => (part === 'odt' ? 'ODT' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('-');
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

function firstPhone(text: string): string | null {
  return /\d{3}-\d{3}-\d{4}/.exec(text)?.[0] ?? null;
}

function followUpWindow(note: string): string | null {
  const pcp = /PCP within (\d+(?: to \d+)? (?:hours?|days?|weeks?))/.exec(note);
  if (pcp) return `within ${pcp[1]}`;
  const any = /within (\d+(?: to \d+)? (?:hours?|days?|weeks?))/.exec(note);
  return any ? `within ${any[1]}` : null;
}

// ---------------------------------------------------------------------------
// The case
// ---------------------------------------------------------------------------

function cleanName(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function localDayIso(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${read('year')}-${read('month')}-${read('day')}`;
}

function caseMedications(avs: AvsDocument, rawText: string): TesterCaseMedication[] {
  return avs.medications.map((medication) => {
    const chartLine = CHART_LINES[medication.name];
    if (!chartLine) throw new Error(`Tester case: no chart line for medicine ${medication.name}`);
    const first = sentences(medication.instructions)[0] ?? '';
    return {
      ...medication,
      ...(first && onOneLine(rawText, first) ? { paperInstructions: first } : {}),
      chartLine,
    };
  });
}

const avsCache = new Map<string, AvsDocument>();
function avsFor(key: TesterEdCaseKey): AvsDocument {
  let avs = avsCache.get(key);
  if (!avs) {
    avs = readAvs(TESTER_CASE_TEXTS[key].rawText);
    avsCache.set(key, avs);
  }
  return avs;
}

export function buildTesterCase(input: TesterCaseInput): TesterCase {
  const entry = testerCaseEntry(input.caseKey ?? DEFAULT_TESTER_CASE_KEY);
  const firstName = cleanName(input.firstName) || 'Test';
  const lastName = cleanName(input.lastName) || 'Tester';
  const patientName = `${firstName} ${lastName}`;
  const visitDateIso = localDayIso(input.visitDate, TESTER_CASE_TIME_ZONE);
  if (isTesterHfCaseKey(entry.key)) {
    return buildHfTesterCase({ caseKey: entry.key, firstName, lastName, patientName, visitDateIso, visitDate: input.visitDate });
  }
  const edKey = entry.key as TesterEdCaseKey;

  const rawText = TESTER_CASE_TEXTS[edKey].rawText;
  const avs = avsFor(edKey);
  const medications = caseMedications(avs, rawText);
  const byAction = (action: TesterMedicationAction) => medications.filter((medication) => medication.action === action);

  const pages: TesterCasePage[] = avs.pages.map((blocks, index) => ({
    number: index + 1,
    blocks: blocks.map((block): TesterCaseBlock => (block.kind === 'medications' ? { ...block, medications } : block)),
    footer: avs.footer,
  }));

  // --- the chart: the papers' own sentences ---------------------------------
  const care = (title: string) => avs.careSections.find((section) => section.title === title)?.text ?? '';
  const instructionSentences = sentences(avs.instructions);
  const homeCare = [...sentences(care('How can you care for yourself at home?')), ...sentences(care('What should you expect?'))];
  const safety = avs.safetySteps.slice(1).flatMap(sentences);
  const instructions = unique([
    ...instructionSentences.filter((sentence) => !isWarningPart(sentence) && !FOLLOW_UP_RE.test(sentence)),
    ...byAction('start').map((medication) => medication.instructions),
    ...homeCare.filter((sentence) => !isWarningPart(sentence) && !FOLLOW_UP_RE.test(sentence)),
    ...safety.filter((sentence) => !isWarningPart(sentence)),
  ]);
  const followUp = unique([
    ...instructionSentences.filter((sentence) => FOLLOW_UP_RE.test(sentence) && !isWarningPart(sentence)),
    ...avs.nextSteps.filter((step) => FOLLOW_UP_RE.test(step) || /\d{3}-\d{3}-\d{4}/.test(step)),
    ...sentences(avs.whatsNext).filter((sentence) => /no upcoming appointments/i.test(sentence)),
  ]);
  const warningSymptoms = unique([
    ...warningSentences(avs.instructions),
    ...warningSentences(care('When should you call for help?')),
    ...avs.safetySteps.flatMap(warningSentences),
  ]);

  const primaryCare = avs.primaryCare;
  const followUpsStructured: StructuredFollowUp[] = primaryCare
    ? [{ provider: primaryCare.name, specialty: 'Primary care', location: primaryCare.address, phone: primaryCare.phone }]
    : [];

  // The papers name no patient and no date: those two come from the sign-up.
  const parsed: DischargeSummaryParsed = {
    patientName,
    dischargeDate: visitDateIso,
    diagnoses: avs.diagnoses,
    medications: medications.map((medication) => medication.chartLine),
    medicationsToStart: byAction('start').map((medication) => medication.chartLine),
    medicationsToContinue: byAction('continue').map((medication) => medication.chartLine),
    medicationsToChange: [],
    medicationsToStop: [],
    medicationIndications: medications.map((medication) => ({ medication: medication.name, indication: medication.purpose })),
    instructions,
    followUp,
    followUpsStructured,
    allergies: [],
    warningSymptoms,
    attending: avs.attending,
    rawText,
    extractedAt: input.visitDate.toISOString(),
  };

  // Shaped like a model reply to the paper-facts prompt. The page check decides
  // what is kept; nothing here is stored without it.
  const contactPhone = (label: string) => {
    const group = avs.contacts.find((entry) => entry.label.replace(/:$/, '') === label);
    return group ? firstPhone(group.items[0] ?? '') : null;
  };
  const helpContacts = [
    { purpose: 'questions', label: 'ED Test Results/Prescription Issues', phone: contactPhone('ED Test Results/Prescription Issues') },
    { purpose: 'patient_services', label: 'Patient Services', phone: contactPhone('Patient Services') },
  ].filter((contact) => contact.phone);
  const window = primaryCare ? followUpWindow(primaryCare.note) : null;
  const paperFactCandidates: Record<string, unknown> = {
    medications: medications.map((medication) => {
      const duration = /for up to \d+ (?:days?|hours?)/.exec(medication.instructions)?.[0];
      // The page check keeps a strength of numbers, units and dose-form words;
      // "4 MG disintegrating tablet" goes as its dose ("4 MG").
      const strength = /^\d+(?:\.\d+)? MG(?: tablet| capsule)?$/.test(medication.strength)
        ? medication.strength
        : (/^\d+(?:\.\d+)? MG/.exec(medication.strength)?.[0] ?? medication.strength);
      return {
        name: medication.name,
        strength,
        commonNames: medication.commonName ? [medication.commonName] : [],
        action: medication.action,
        purpose: medication.purpose,
        ...(medication.paperInstructions ? { instructions: medication.paperInstructions } : {}),
        ...(duration && onOneLine(rawText, duration) ? { duration } : {}),
      };
    }),
    pharmacies: avs.pharmacy
      ? [
          {
            name: avs.pharmacy.name,
            address: avs.pharmacy.address,
            phone: avs.pharmacy.phone,
            medications: medications.filter((m) => avs.pharmacy?.note.includes(m.name)).map((m) => m.name),
          },
        ]
      : [],
    followUps: primaryCare
      ? [
          {
            kind: 'referral',
            title: `Schedule an appointment with ${primaryCare.name}`,
            provider: primaryCare.name,
            address: primaryCare.address,
            phone: primaryCare.phone,
            ...(window ? { window } : {}),
            notes: [primaryCare.note],
          },
        ]
      : [],
    helpContacts,
    otherContacts: [],
  };

  // --- the summary to skim: the papers' facts, lightly arranged --------------
  const vitals = (label: string) => avs.vitals.find((vital) => vital.label === label)?.value;
  const vitalsLine = [
    vitals('Blood Pressure') && `Blood pressure ${vitals('Blood Pressure')}`,
    vitals('Pulse') && `pulse ${vitals('Pulse')}`,
    vitals('Oxygen Saturation') && `oxygen ${vitals('Oxygen Saturation')}`,
  ]
    .filter(Boolean)
    .join(', ');
  const noneRe = /^None\b/;
  const summary: TesterCaseSummary = {
    headline: `${avs.reasonForVisit}, going home from the ED`,
    story: `You are ${firstName}. You came to the emergency department today with ${lowerFirst(avs.reasonForVisit)}. The team checked you and is sending you home with the papers below.`,
    whatWasFound: [...avs.labs, ...avs.imaging.filter((line) => !noneRe.test(line)), ...(vitalsLine ? [vitalsLine] : [])],
    medicineChanges: medications.map((medication) => ({
      action: medication.action,
      label: medication.action === 'start' ? 'Start' : 'Keep taking',
      text: `${medication.name} (${titleCase(medication.commonName)}) ${medication.strength.replace(/ MG /, ' mg ')}: ${sentences(medication.instructions)[0] ?? medication.instructions}`,
    })),
    followUps: primaryCare
      ? unique([primaryCare.note, `${primaryCare.name}: ${primaryCare.phone}`, ...sentences(avs.whatsNext).filter((s) => /no upcoming appointments/i.test(s))])
      : [],
    warningSigns: warningSentences(avs.instructions).length ? warningSentences(avs.instructions) : warningSentences(care('When should you call for help?')),
  };

  return {
    key: entry.key,
    program: 'ed',
    conditionLabel: entry.condition.label,
    qualityLabel: entry.quality.label,
    edDiagnosis: entry.condition.edDiagnosis,
    patientName,
    visitDateIso,
    pdfUrlPath: entry.pdfUrlPath,
    summary,
    document: { title: 'After Visit Summary', pages },
    rawText,
    parsed,
    paperFactCandidates,
  };
}
