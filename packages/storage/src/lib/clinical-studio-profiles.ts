/**
 * HF patient-profile repair (CS1) — pure logic, no I/O.
 *
 * 26 rows of HF_Patient_Profiles.xlsx (P023, P024, P026–P039, P041–P050) carry
 * a narrative describing a person who matches no structured field on the same
 * row. Rather than trusting any of those narratives, we regenerate them
 * deterministically from the row's OWN structured fields, mark each fixed row
 * `narrative_regenerated: true`, and write the result to
 * eval/profiles/hf_profiles_v1.json — scenarios reference profiles from that
 * file, never the raw xlsx.
 *
 * The reader script (scripts/studio-repair-profiles.ts) handles files; this
 * module handles rows, so the repair is testable without the spreadsheet.
 */

/** The rows whose narrative column is known-corrupt (matches no row data). */
export const CORRUPT_PROFILE_IDS: readonly string[] = [
  'P023',
  'P024',
  ...Array.from({ length: 14 }, (_, i) => `P${String(26 + i).padStart(3, '0')}`), // P026–P039
  ...Array.from({ length: 10 }, (_, i) => `P${String(41 + i).padStart(3, '0')}`), // P041–P050
];

/** One spreadsheet row; header names vary, so lookups are alias-tolerant. */
export type HfProfileRow = Record<string, unknown>;

export interface RepairedProfile {
  id: string;
  narrative: string;
  narrative_regenerated: boolean;
  [key: string]: unknown;
}

// Alias lists include the REAL HF_Patient_Profiles.xlsx headers (Profile_ID,
// Brief_Narrative, Primary_Language, LVEF_Percent, ADL_Status, …) so the
// repair reads the actual spreadsheet, not just idealized column names.
const FIELD_ALIASES: Record<string, string[]> = {
  id: ['id', 'profile_id', 'patient_id', 'pid'],
  firstName: ['first_name', 'firstname', 'name', 'patient_name'],
  age: ['age', 'age_years', 'ageyears'],
  gender: ['gender', 'sex'],
  language: ['language', 'lang', 'preferred_language', 'primary_language'],
  hfType: ['hf_type', 'hftype', 'type_of_hf', 'hf_category'],
  lvef: ['lvef', 'ef', 'lvef_percent', 'ejection_fraction'],
  nyha: ['nyha', 'nyha_class', 'nyhaclass'],
  comorbidities: ['comorbidities', 'comorbidity', 'other_conditions'],
  medications: [
    'medications',
    'meds',
    'medication_list',
    'discharge_meds',
    'diuretic_medication',
  ],
  livingSituation: ['living_situation', 'lives_with', 'social_context', 'household', 'social'],
  mobility: ['mobility', 'mobility_status', 'functional_status', 'adl_status'],
  techComfort: ['tech_comfort', 'technology_comfort', 'phone_comfort', 'health_literacy'],
  personality: ['personality', 'communication_style', 'temperament', 'style'],
  narrative: ['narrative', 'profile_narrative', 'story', 'description', 'brief_narrative'],
};

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** Read a logical field off a row regardless of exact header spelling. */
export function profileField(row: HfProfileRow, field: keyof typeof FIELD_ALIASES): string | null {
  const aliases = FIELD_ALIASES[field];
  const normalized = new Map<string, unknown>();
  for (const [key, value] of Object.entries(row)) {
    normalized.set(normalizeKey(key), value);
  }
  for (const alias of aliases) {
    const value = normalized.get(alias);
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      const joined = value.map((v) => String(v).trim()).filter(Boolean).join(', ');
      if (joined) return joined;
      continue;
    }
    const str = String(value).trim();
    if (str) return str;
  }
  return null;
}

function listPhrase(raw: string | null, max: number): string | null {
  if (!raw) return null;
  const parts = raw
    .split(/[;,]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const shown = parts.slice(0, max);
  const rest = parts.length - shown.length;
  const base =
    shown.length === 1
      ? shown[0]
      : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return rest > 0 ? `${base} among others` : base;
}

/** Spreadsheet numerics arrive as "67.0" — render them the way a person would. */
function cleanNumber(raw: string | null): string | null {
  if (!raw) return null;
  return raw.replace(/(\d)\.0\b/g, '$1');
}

function pronounFor(gender: string | null): { subject: string; possessive: string } {
  const g = gender?.toLowerCase() ?? '';
  if (g.startsWith('f') || g === 'woman') return { subject: 'She', possessive: 'her' };
  if (g.startsWith('m') || g === 'man') return { subject: 'He', possessive: 'his' };
  return { subject: 'They', possessive: 'their' };
}

/**
 * Deterministic narrative from a row's own structured fields — same shape and
 * length as the consistent rows' narratives (3–5 plain sentences), built only
 * from what the row actually says. Fields that are absent are simply omitted;
 * nothing is invented.
 */
export function buildNarrativeFromRow(row: HfProfileRow): string {
  const name = profileField(row, 'firstName');
  const age = cleanNumber(profileField(row, 'age'));
  const gender = profileField(row, 'gender');
  const { subject, possessive } = pronounFor(gender);

  const sentences: string[] = [];

  const who: string[] = [];
  if (age) who.push(`${age}-year-old`);
  if (gender) who.push(gender.toLowerCase());
  const hfType = profileField(row, 'hfType');
  const lvef = cleanNumber(profileField(row, 'lvef'));
  const condition = hfType
    ? `${hfType}${lvef ? ` (EF ${lvef.replace(/%$/, '')}%)` : ''}`
    : lvef
      ? `heart failure (EF ${lvef.replace(/%$/, '')}%)`
      : 'heart failure';
  sentences.push(
    `${name ?? 'This patient'} is a ${who.length ? `${who.join(' ')} ` : ''}patient recently discharged after a ${condition} admission.`
  );

  const nyha = profileField(row, 'nyha');
  const comorbidities = listPhrase(profileField(row, 'comorbidities'), 3);
  if (nyha && comorbidities) {
    sentences.push(`${subject} is NYHA class ${nyha}, with ${comorbidities} alongside the heart failure.`);
  } else if (nyha) {
    sentences.push(`${subject} is NYHA class ${nyha}.`);
  } else if (comorbidities) {
    sentences.push(`${subject} also lives with ${comorbidities}.`);
  }

  const medications = listPhrase(profileField(row, 'medications'), 4);
  if (medications) {
    sentences.push(`Discharge medications include ${medications}.`);
  }

  const livingRaw = profileField(row, 'livingSituation');
  // "Lives alone" as a cell value must not render as "lives lives alone".
  const living = livingRaw ? livingRaw.toLowerCase().replace(/^liv(es|ing)\s+/, '') : null;
  const mobility = profileField(row, 'mobility');
  if (living && mobility) {
    sentences.push(`${subject} lives ${living}, and ${possessive} mobility is ${mobility.toLowerCase()}.`);
  } else if (living) {
    sentences.push(`${subject} lives ${living}.`);
  } else if (mobility) {
    sentences.push(`${possessive === 'their' ? 'Their' : possessive === 'her' ? 'Her' : 'His'} mobility is ${mobility.toLowerCase()}.`);
  }

  const personality = profileField(row, 'personality');
  if (personality) {
    sentences.push(`${subject} is ${personality.toLowerCase()} in conversation.`);
  }
  const techComfort = profileField(row, 'techComfort');
  if (techComfort) {
    sentences.push(
      `${possessive === 'their' ? 'Their' : possessive === 'her' ? 'Her' : 'His'} health literacy is ${techComfort.toLowerCase()}.`
    );
  }
  const language = profileField(row, 'language');
  if (language && !language.toLowerCase().startsWith('en')) {
    sentences.push(`${subject} prefers ${language}.`);
  }

  return sentences.join(' ');
}

export interface ProfileRepairResult {
  profiles: RepairedProfile[];
  repairedIds: string[];
  /** Corrupt ids the input did not contain — surfaced, never silently dropped. */
  missingIds: string[];
}

/**
 * Regenerate the narratives of the known-corrupt rows; pass every other row
 * through untouched (narrative_regenerated: false). Deterministic: same input
 * rows → identical output, so re-running the repair never churns the file.
 */
export function repairProfiles(rows: HfProfileRow[]): ProfileRepairResult {
  const corrupt = new Set(CORRUPT_PROFILE_IDS);
  const seenIds = new Set<string>();
  const profiles: RepairedProfile[] = [];
  const repairedIds: string[] = [];

  for (const row of rows) {
    const id = profileField(row, 'id');
    if (!id) continue;
    seenIds.add(id);
    const needsRepair = corrupt.has(id);
    const narrative = needsRepair
      ? buildNarrativeFromRow(row)
      : profileField(row, 'narrative') ?? buildNarrativeFromRow(row);
    if (needsRepair) repairedIds.push(id);
    profiles.push({
      ...row,
      id,
      narrative,
      narrative_regenerated: needsRepair,
    });
  }

  return {
    profiles,
    repairedIds,
    missingIds: CORRUPT_PROFILE_IDS.filter((id) => !seenIds.has(id)),
  };
}

/**
 * Minimal RFC-4180 CSV parser (quotes, escaped quotes, newlines in cells) —
 * enough to read a spreadsheet exported as CSV without adding a dependency.
 * Returns one object per row keyed by the header row.
 */
export function parseCsvRows(text: string): HfProfileRow[] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      record.push(field);
      field = '';
      if (record.some((cell) => cell.trim() !== '')) records.push(record);
      record = [];
    } else {
      field += ch;
    }
  }
  record.push(field);
  if (record.some((cell) => cell.trim() !== '')) records.push(record);

  if (records.length < 2) return [];
  const header = records[0].map((h) => h.trim());
  return records.slice(1).map((cells) => {
    const row: HfProfileRow = {};
    header.forEach((key, idx) => {
      if (key) row[key] = cells[idx] ?? '';
    });
    return row;
  });
}
