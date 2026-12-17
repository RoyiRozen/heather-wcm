/**
 * Tester workflow: the cases a tester can play (Dec 2, 2026).
 *
 * Five conditions, each printed three ways (High, Average and Poor quality
 * papers), from Royi's "Medcomm PDF" folder: 15 fictional After Visit
 * Summaries in one layout. The tester picks both on /try. Each case is ONE PDF
 * under apps/dashboard/frontend/public/tester/cases/<condition>-<quality>.pdf;
 * its text is extracted by `npm run tester:case-text` into
 * case-text.generated.ts and read into a case by avs.ts + case.ts.
 *
 * Dec 16, 2026: plus heart failure (HF) cases, built from the Clinical Studio
 * HF profiles (eval/profiles/hf_profiles_v1.json). An HF case has no PDF; its
 * papers are the profile's discharge text (hf-case.ts). docs/tester-workflow/HF_PLAN.md.
 *
 * Pure: no I/O.
 */

export const TESTER_CONDITIONS = [
  {
    key: 'chest_pain',
    label: 'Chest pain',
    /** patients.ed_diagnosis: the keyed ED module, or null (Heather reads the papers' diagnosis). */
    edDiagnosis: 'chest_pain_normal_workup',
  },
  { key: 'abdominal_pain', label: 'Abdominal pain', edDiagnosis: 'abdominal_pain_normal_workup' },
  { key: 'diarrhea', label: 'Diarrhea', edDiagnosis: null },
  { key: 'nausea_vomiting_antiemetic', label: 'Nausea and vomiting, with a new medicine', edDiagnosis: null },
  { key: 'nausea_vomiting', label: 'Nausea and vomiting, no new medicine', edDiagnosis: null },
] as const;

export const TESTER_QUALITIES = [
  { key: 'high', label: 'High quality' },
  { key: 'average', label: 'Average quality' },
  { key: 'poor', label: 'Poor quality' },
] as const;

export type TesterConditionKey = (typeof TESTER_CONDITIONS)[number]['key'];
export type TesterQualityKey = (typeof TESTER_QUALITIES)[number]['key'];
/** ED cases: `<condition>.<quality>`. HF cases: `hf.<case>`. Stored in tester_sessions.case_key (varchar 40). */
export type TesterEdCaseKey = `${TesterConditionKey}.${TesterQualityKey}`;

/**
 * The HF cases (Dec 16, 2026). Each is one Clinical Studio HF profile; the
 * profile's own discharge text is the papers. Only profiles whose papers carry
 * no fixed dates are listed (P023's papers name March 2026 appointments).
 */
export const TESTER_HF_CASES = [
  {
    key: 'hf.new_water_pill',
    profileId: 'P051',
    label: 'Heart failure, new water pill',
    detail: 'Home from the hospital today. A new water pill, two medicines to keep taking.',
  },
  {
    key: 'hf.entresto_no_scale',
    profileId: 'P052',
    label: 'Heart failure, new Entresto, no scale yet',
    detail: 'Home from the hospital today. Entresto replaces lisinopril; the scale has not arrived.',
  },
] as const;

export type TesterHfCaseKey = (typeof TESTER_HF_CASES)[number]['key'];
export type TesterCaseKey = TesterEdCaseKey | TesterHfCaseKey;

/** Which program a run plays: the ED lane or heart failure. */
export type TesterProgram = 'ed' | 'hf';

/** The case every run before Dec 2, 2026 played (same PDF bytes as chest_pain.high). */
export const LEGACY_TESTER_CASE_KEY = 'chest_pain_v2';
export const DEFAULT_TESTER_CASE_KEY: TesterCaseKey = 'chest_pain.high';

export interface TesterCaseEntry {
  key: TesterCaseKey;
  program: TesterProgram;
  condition: { key: string; label: string; edDiagnosis: string | null };
  quality: { key: string; label: string };
  /** Where the page opens the exact PDF (a static file of the dashboard frontend); HF cases have none. */
  pdfUrlPath: string | null;
  /** HF only: the Clinical Studio profile the case is built from. */
  hfProfileId?: string;
}

/** The quality slot of an HF case (its papers are the hospital's, not a quality variant). */
export const TESTER_HF_QUALITY = { key: 'hospital', label: 'Hospital discharge' } as const;

export const TESTER_CASES: TesterCaseEntry[] = [
  ...TESTER_CONDITIONS.flatMap((condition) =>
    TESTER_QUALITIES.map((quality) => ({
      key: `${condition.key}.${quality.key}` as TesterCaseKey,
      program: 'ed' as const,
      condition,
      quality,
      pdfUrlPath: `/tester/cases/${condition.key}-${quality.key}.pdf`,
    }))
  ),
  ...TESTER_HF_CASES.map((hf) => ({
    key: hf.key,
    program: 'hf' as const,
    condition: { key: hf.key, label: hf.label, edDiagnosis: null },
    quality: TESTER_HF_QUALITY,
    pdfUrlPath: null,
    hfProfileId: hf.profileId,
  })),
];

const BY_KEY = new Map<string, TesterCaseEntry>(TESTER_CASES.map((entry) => [entry.key, entry]));

/** A case key a tester sent, or null when it names no case. */
export function parseTesterCaseKey(value: unknown): TesterCaseKey | null {
  return typeof value === 'string' && BY_KEY.has(value) ? (value as TesterCaseKey) : null;
}

/** The case of a stored session: the legacy key and anything unknown play the default. */
export function testerCaseEntry(key: string | null | undefined): TesterCaseEntry {
  return BY_KEY.get(String(key ?? '')) ?? (BY_KEY.get(DEFAULT_TESTER_CASE_KEY) as TesterCaseEntry);
}

/** The program of a stored session's case. */
export function testerProgramOf(key: string | null | undefined): TesterProgram {
  return testerCaseEntry(key).program;
}

/** What the sign-up page offers. */
export function testerCaseOptions() {
  return {
    conditions: TESTER_CONDITIONS.map(({ key, label }) => ({ key, label })),
    qualities: TESTER_QUALITIES.map(({ key, label }) => ({ key, label })),
    hfCases: TESTER_HF_CASES.map(({ key, label, detail }) => ({ key, label, detail })),
    defaultCaseKey: DEFAULT_TESTER_CASE_KEY,
  };
}
