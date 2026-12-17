/**
 * Clinical Studio: profile row → `hf_patient_profiles` columns.
 *
 * A studio scenario patient used to be built from ONE thing — the profile's
 * discharge-instructions text, run through the manual-intake parser. That
 * parser knows about diagnoses, medications, weight, and targets, and nothing
 * else. Everything a reviewer actually recognises the patient by — that she
 * lives alone, has no scale, weighs herself once a week, misses doses because
 * of pill burden, is bedbound, reads at a marginal health-literacy level —
 * sits in named columns on the SAME profile row and was simply dropped on the
 * floor. `hf_patient_profiles` has a column for nearly every one of them.
 *
 * So this module maps the row's own structured fields onto those columns. It
 * is deliberately pure (no I/O, no schema import beyond types) so the mapping
 * is testable without a database, and deliberately conservative: a field the
 * row does not carry is left `undefined` rather than guessed, because the
 * caller merges these UNDER the parser's output — the discharge document
 * always wins where the two disagree.
 */

/** One row of eval/profiles/hf_profiles_v1.json. */
export type StudioProfileRow = Record<string, unknown>;

export type HfType = 'hfrEF' | 'hfpef' | 'hfmrEF' | 'unknown';
export type NyhaClass = 'I' | 'II' | 'III' | 'IV' | 'unknown';
export type AdherenceLevel = 'non_compliant' | 'sometimes_compliant' | 'compliant' | 'unknown';
export type FinancialStrain = 'none' | 'mild' | 'moderate' | 'severe' | 'unknown';
export type DepressionSeverity = 'none' | 'mild' | 'moderate' | 'severe' | 'unknown';

/** Case/punctuation-insensitive lookup — headers vary across profile vintages. */
function field(row: StudioProfileRow, ...names: string[]): string | undefined {
  const normalized = new Map<string, unknown>();
  for (const [key, value] of Object.entries(row)) {
    normalized.set(key.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''), value);
  }
  for (const name of names) {
    const value = normalized.get(name.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
    if (value === undefined || value === null) continue;
    const str = Array.isArray(value)
      ? value.map(String).map((s) => s.trim()).filter(Boolean).join(', ')
      : String(value).trim();
    // "Prefer not to say" is a real answer about disclosure, not a value we
    // should print back to a clinician as if it described the patient.
    if (!str || /^(prefer not to say|n\/?a|unknown|none given)$/i.test(str)) continue;
    return str;
  }
  return undefined;
}

/** Spreadsheet numerics arrive as "73.0". */
function intField(row: StudioProfileRow, ...names: string[]): number | undefined {
  const raw = field(row, ...names);
  if (!raw) return undefined;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? Math.round(value) : undefined;
}

/** Decimal kept as a string — the column is `decimal`, and drizzle wants text. */
function decimalField(row: StudioProfileRow, ...names: string[]): string | undefined {
  const raw = field(row, ...names);
  if (!raw) return undefined;
  const value = Number.parseFloat(raw.replace(/%$/, ''));
  return Number.isFinite(value) ? String(value) : undefined;
}

/**
 * The profiles describe adherence in prose ("Occasionally misses", "Usually",
 * "Not compliant"); the column is a four-value enum. Anything unrecognised
 * stays `undefined` so the column keeps its 'unknown' default rather than
 * being asserted wrongly.
 */
export function mapAdherence(raw: string | undefined): AdherenceLevel | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  if (/^(always|compliant|adherent|good)\b/.test(value)) return 'compliant';
  if (/^(usually|mostly|generally)\b/.test(value)) return 'compliant';
  if (/(^|\b)(non[-\s]?adherent|non[-\s]?compliant|not compliant|never)\b/.test(value)) {
    return 'non_compliant';
  }
  if (/\bfrequently misses\b/.test(value)) return 'non_compliant';
  if (/\b(sometimes|occasionally|intermittent)/.test(value)) return 'sometimes_compliant';
  return undefined;
}

function mapLevel<T extends string>(
  raw: string | undefined,
  allowed: readonly T[]
): T | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  return allowed.find((option) => option === value);
}

/** "HFrEF" / "HFpEF" / "HFmrEF", however the row cases it. */
export function mapHfType(raw: string | undefined): HfType | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase().replace(/[^a-z]/g, '');
  if (value === 'hfref') return 'hfrEF';
  if (value === 'hfpef') return 'hfpef';
  if (value === 'hfmref') return 'hfmrEF';
  return undefined;
}

/** "III", "Class III", "3" → 'III'. */
export function mapNyhaClass(raw: string | undefined): NyhaClass | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toUpperCase().replace(/^CLASS\s*/, '').trim();
  if (['I', 'II', 'III', 'IV'].includes(value)) return value as NyhaClass;
  const numeric = { '1': 'I', '2': 'II', '3': 'III', '4': 'IV' }[value];
  return (numeric as NyhaClass) ?? undefined;
}

export function mapFinancialStrain(raw: string | undefined): FinancialStrain | undefined {
  return mapLevel(raw, ['none', 'mild', 'moderate', 'severe'] as const);
}

export function mapDepressionSeverity(raw: string | undefined): DepressionSeverity | undefined {
  return mapLevel(raw, ['none', 'mild', 'moderate', 'severe'] as const);
}

/** The subset of `hf_patient_profiles` this mapping can fill from a profile row. */
export interface StudioHfProfileFields {
  profileId?: string;
  hfType?: HfType;
  nyhaClass?: NyhaClass;
  age?: number;
  gender?: string;
  race?: string;
  ethnicity?: string;
  primaryLanguage?: string;
  borough?: string;
  neighborhood?: string;
  housingType?: string;
  livingSituation?: string;
  primaryCaregiver?: string;
  lvefPercent?: string;
  comorbidities?: string;
  educationLevel?: string;
  insurance?: string;
  incomeLevel?: string;
  financialStrain?: FinancialStrain;
  sviLevel?: string;
  sdiLevel?: string;
  foodSecurity?: string;
  housingStability?: string;
  transportationAccess?: string;
  socialSupport?: string;
  healthLiteracy?: string;
  diureticMedication?: string;
  diureticDose?: string;
  diureticFrequency?: string;
  additionalDiuretic?: string;
  mraUse?: string;
  numberHospitalizations2yr?: number;
  numberEdVisits2yr?: number;
  stageOfChange?: string;
  preferredContact?: string;
  medicationAdherence?: AdherenceLevel;
  mainAdherenceBarrier?: string;
  weightMonitoringFrequency?: string;
  weightMonitoringBarrier?: string;
  fluidAdherence?: AdherenceLevel;
  dietAdherence?: AdherenceLevel;
  dietBarrier?: string;
  symptomBurden?: string;
  uclaLonelinessScore?: number;
  depressionSeverity?: DepressionSeverity;
  adlStatus?: string;
  cognitiveStatus?: string;
  briefNarrative?: string;
}

/**
 * Everything the profile row itself states, mapped onto column names. Keys
 * whose value is `undefined` are dropped so this can be spread over the
 * parser's output without blanking a field the document filled in.
 */
export function studioHfProfileFieldsFromRow(
  row: StudioProfileRow | null | undefined
): StudioHfProfileFields {
  if (!row) return {};

  const fields: StudioHfProfileFields = {
    profileId: field(row, 'Profile_ID', 'id'),
    hfType: mapHfType(field(row, 'HF_Type')),
    nyhaClass: mapNyhaClass(field(row, 'NYHA_Class')),
    age: intField(row, 'Age'),
    gender: field(row, 'Gender'),
    race: field(row, 'Race'),
    ethnicity: field(row, 'Ethnicity'),
    primaryLanguage: field(row, 'Primary_Language'),
    borough: field(row, 'Borough'),
    neighborhood: field(row, 'Neighborhood'),
    housingType: field(row, 'Housing_Type'),
    livingSituation: field(row, 'Living_Situation'),
    primaryCaregiver: field(row, 'Primary_Caregiver'),
    lvefPercent: decimalField(row, 'LVEF_Percent'),
    comorbidities: field(row, 'Comorbidities'),
    educationLevel: field(row, 'Education_Level'),
    insurance: field(row, 'Insurance'),
    incomeLevel: field(row, 'Income_Level'),
    financialStrain: mapFinancialStrain(field(row, 'Financial_Strain')),
    sviLevel: field(row, 'SVI_Level'),
    sdiLevel: field(row, 'SDI_Level'),
    foodSecurity: field(row, 'Food_Security'),
    housingStability: field(row, 'Housing_Stability'),
    transportationAccess: field(row, 'Transportation_Access'),
    socialSupport: field(row, 'Social_Support'),
    healthLiteracy: field(row, 'Health_Literacy'),
    diureticMedication: field(row, 'Diuretic_Medication'),
    diureticDose: field(row, 'Diuretic_Dose'),
    diureticFrequency: field(row, 'Diuretic_Frequency'),
    additionalDiuretic: field(row, 'Additional_Diuretic'),
    mraUse: field(row, 'MRA_Use'),
    numberHospitalizations2yr: intField(row, 'Number_Hospitalizations_2yr'),
    numberEdVisits2yr: intField(row, 'Number_ED_Visits_2yr'),
    stageOfChange: field(row, 'Stage_of_Change'),
    preferredContact: field(row, 'Preferred_Contact'),
    medicationAdherence: mapAdherence(field(row, 'Medication_Adherence')),
    mainAdherenceBarrier: field(row, 'Main_Adherence_Barrier'),
    weightMonitoringFrequency: field(row, 'Weight_Monitoring_Frequency'),
    weightMonitoringBarrier: field(row, 'Weight_Monitoring_Barrier'),
    fluidAdherence: mapAdherence(field(row, 'Fluid_Adherence')),
    dietAdherence: mapAdherence(field(row, 'Diet_Adherence')),
    dietBarrier: field(row, 'Diet_Barrier'),
    symptomBurden: field(row, 'Symptom_Burden'),
    uclaLonelinessScore: intField(row, 'UCLA_Loneliness_Score'),
    depressionSeverity: mapDepressionSeverity(field(row, 'Depression_Severity')),
    adlStatus: field(row, 'ADL_Status'),
    cognitiveStatus: field(row, 'Cognitive_Status'),
    // The REPAIRED narrative (clinical-studio-profiles.ts regenerates the 26
    // corrupt ones); `narrative` is written back over `Brief_Narrative`, so
    // prefer it and never fall back to a narrative known to describe someone
    // else.
    briefNarrative: field(row, 'narrative', 'Brief_Narrative'),
  };

  for (const key of Object.keys(fields) as (keyof StudioHfProfileFields)[]) {
    if (fields[key] === undefined) delete fields[key];
  }
  return fields;
}
