/**
 * Helpers that read demographics and a clinical/medical summary out of the data
 * we already store on a patient (patientProfile + caseContext + AI interactions).
 *
 * Important: for clinical display we never fabricate values — if something isn't
 * in the record we surface "Not recorded" rather than inventing it. (The edit
 * flow lets the care team fill gaps.)
 */
import type { AIInteraction, Patient } from '../../api';

function parseContext(patient: Patient): Record<string, unknown> {
  const ctx = patient.caseContext;
  if (!ctx) return {};
  if (typeof ctx === 'string') {
    try {
      return JSON.parse(ctx) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return ctx as Record<string, unknown>;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Strip legacy demo markers from stored diagnosis strings for display. */
function clinicalDiagnosis(v: unknown): string | undefined {
  const raw = str(v);
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s*\(demo\)\s*/gi, '').trim();
  return cleaned || undefined;
}

function ageFromDob(dob: unknown): number | undefined {
  const s = str(dob);
  if (!s) return undefined;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return undefined;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  return age >= 0 && age <= 120 ? age : undefined;
}

/** Raw DOB from caseContext, trying the same aliases identity verification reads. */
function rawDob(ctx: Record<string, unknown>): string | undefined {
  return (
    str(ctx.dob) ??
    str(ctx.dateOfBirth) ??
    str(ctx.date_of_birth) ??
    str(ctx.birthdate) ??
    str(ctx.birth_date)
  );
}

/** Format a stored DOB for display (e.g. "Jul 6, 1943"); falls back to raw text. */
function formatDob(dob: string | undefined): string | undefined {
  if (!dob) return undefined;
  // Parse YYYY-MM-DD as a local date to avoid a UTC off-by-one.
  const iso = dob.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  const d = iso
    ? new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))
    : new Date(dob);
  if (Number.isNaN(d.getTime())) return dob.trim() || undefined;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

export interface Demographics {
  age?: number;
  dob?: string;
  gender?: string;
  race?: string;
  phone?: string;
  email?: string;
  language?: string;
  mrn?: string;
  insuranceProvider?: string;
  insuranceStatus?: string;
  address?: string;
  referringPhysician?: string;
  lastVisit?: string;
  diseasePhase?: string;
  dischargeDate?: string;
  diagnosis?: string;
  // Discharge-report fields that were parsed into caseContext at enrolment but
  // had no home on the profile, so the report showed them and the chart did not.
  allergies?: string[];
  hospital?: string;
  attending?: string;
  careTeam?: string;
  /** First follow-up appointment from the discharge summary, as one line. */
  nextFollowUp?: string;
}

/** Normalise a caseContext value that may be a string, an array, or absent. */
function strList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const list = value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter(Boolean);
    return list.length ? list : undefined;
  }
  const single = str(value);
  return single ? [single] : undefined;
}

/**
 * One readable line for the earliest follow-up in the discharge summary.
 * `followUpsStructured` carries provider/specialty/date/location/phone; the
 * plain `followUp` list is a pre-joined string, used as the fallback.
 */
/** A value the care team set on the profile (`caseContext.careTeamEdits`), if any. */
export function careTeamEdit(ctx: Record<string, unknown>, key: 'diagnosis' | 'followUp'): string | undefined {
  const edits = ctx.careTeamEdits;
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) return undefined;
  return str((edits as Record<string, unknown>)[key]);
}

/** The return precautions the care team set on the profile, if any. */
export function careTeamWarningSigns(ctx: Record<string, unknown>): string[] | undefined {
  const edits = ctx.careTeamEdits;
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) return undefined;
  const list = strList((edits as Record<string, unknown>).warningSigns);
  return list && list.length > 0 ? list : undefined;
}

/** Everything the care team changed on the profile, for the Discharge document card. */
export function careTeamEditsOf(patient: Patient): {
  diagnosis?: string;
  followUp?: string;
  warningSigns?: string[];
} {
  const ctx = parseContext(patient);
  const diagnosis = careTeamEdit(ctx, 'diagnosis');
  const followUp = careTeamEdit(ctx, 'followUp');
  const warningSigns = careTeamWarningSigns(ctx);
  return { ...(diagnosis ? { diagnosis } : {}), ...(followUp ? { followUp } : {}), ...(warningSigns ? { warningSigns } : {}) };
}

/** The return precautions as read from the papers (the parsed summary first, then enrollment). */
export function paperWarningSigns(ctx: Record<string, unknown>): string[] {
  const summary = ctx.dischargeSummary;
  const fromSummary =
    summary && typeof summary === 'object' && !Array.isArray(summary)
      ? strList((summary as Record<string, unknown>).warningSymptoms)
      : undefined;
  return fromSummary ?? strList(ctx.warningSymptoms) ?? [];
}

function firstFollowUp(ctx: Record<string, unknown>): string | undefined {
  const structured = ctx.followUpsStructured;
  if (Array.isArray(structured) && structured.length) {
    const entry = structured[0] as Record<string, unknown>;
    const line = [
      str(entry.provider),
      str(entry.specialty) ? `(${str(entry.specialty)})` : undefined,
      str(entry.date),
      str(entry.time),
    ]
      .filter(Boolean)
      .join(' ');
    if (line.trim()) return line.trim();
  }
  return strList(ctx.followUp)?.[0];
}

/**
 * Sentence-case the first letter of a descriptive value.
 *
 * Source data is inconsistent — `gender` alone holds all four of "Female",
 * "female", "Male", "male" — and `diseasePhase` is stored entirely lowercase
 * ("post-acute-followup"), so it rendered as "post acute followup".
 *
 * Applied ONLY to descriptive fields. Identifiers and contact details are left
 * exactly as stored: an MRN is a key that must match the source system
 * character for character, and an email is conventionally lowercase. Dates are
 * formatted elsewhere and start with a digit anyway.
 */
export function capitalizeFirst<T extends string | undefined>(value: T): T {
  if (!value) return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  return (trimmed.charAt(0).toUpperCase() + trimmed.slice(1)) as T;
}

export function deriveDemographics(patient: Patient): Demographics {
  const ctx = parseContext(patient);
  const p = patient.patientProfile;

  const assembled = [ctx.street, ctx.city, ctx.state, ctx.zip].map(str).filter(Boolean).join(', ');
  const address =
    str(ctx.homeAddress) ??
    str(ctx.address) ??
    str(ctx.location) ??
    (assembled || undefined);

  const languageLabel = patient.language === 'es' ? 'Spanish' : patient.language === 'en' ? 'English' : patient.language;

  const dob = rawDob(ctx);

  return {
    age: (typeof p?.age === 'number' ? p.age : undefined) ?? (typeof ctx.age === 'number' ? (ctx.age as number) : undefined) ?? ageFromDob(dob),
    dob: formatDob(dob),
    // Descriptive fields are sentence-cased; phone, email and MRN deliberately
    // are not — see capitalizeFirst.
    gender: capitalizeFirst(str(p?.gender) ?? str(ctx.gender)),
    race: capitalizeFirst(str(p?.race) ?? str(ctx.race)),
    phone: patient.phone,
    email: str(patient.email),
    language: languageLabel,
    mrn: str(ctx.medicalRecordNumber) ?? str(ctx.mrn),
    insuranceProvider: capitalizeFirst(
      str(p?.insuranceProvider) ?? str(ctx.insuranceProvider) ?? str(ctx.payer)
    ),
    insuranceStatus: capitalizeFirst(str(p?.insuranceStatus) ?? str(ctx.insuranceStatus)),
    address: capitalizeFirst(address || undefined),
    referringPhysician: capitalizeFirst(str(ctx.physicianName) ?? str(ctx.referringGroup)),
    lastVisit: str(ctx.dateOfVisit),
    diseasePhase: capitalizeFirst(
      patient.diseasePhase && patient.diseasePhase !== 'unknown'
        ? patient.diseasePhase.replace(/-/g, ' ')
        : undefined
    ),
    dischargeDate: str(patient.dischargeDate),
    // A diagnosis or follow-up the care team set on the profile wins (Nov 6, 2026).
    diagnosis: careTeamEdit(ctx, 'diagnosis') ?? clinicalDiagnosis(ctx.diagnosis) ?? clinicalDiagnosis(ctx.primaryDiagnosis),
    allergies: strList(ctx.allergies),
    hospital: capitalizeFirst(str(ctx.hospital) ?? str(ctx.dischargeHospital)),
    attending: capitalizeFirst(str(ctx.attending) ?? str(ctx.attendingPhysician)),
    careTeam: capitalizeFirst(str(ctx.careTeam)),
    nextFollowUp: careTeamEdit(ctx, 'followUp') ?? firstFollowUp(ctx),
  };
}

/** Longest a single entry can be before the value reads as prose, not a list. */
const MAX_DIAGNOSIS_ENTRY_CHARS = 90;

/**
 * Split a diagnosis value into separate conditions for bulleting.
 *
 * The field holds two different shapes in practice. Most records are a
 * comma-joined list ("COPD exacerbation, Acute bronchitis, Hypertension") which
 * should bullet. Some are a clinical narrative ("...ischemic cardiomyopathy s/p
 * MI; remote ICD in place. Recent hospitalization for...") which must NOT be
 * chopped at its commas. Returns null for the narrative case so the caller
 * renders it as a paragraph.
 *
 * Separators inside parentheses are ignored — "Distal radius fracture (closed,
 * right)" is one diagnosis, not two.
 */
export function splitDiagnoses(value?: string): string[] | null {
  const text = value?.trim();
  if (!text) return null;

  // A sentence boundary means prose. Checked before splitting so a narrative is
  // never torn apart at the commas inside its clauses.
  if (/\.\s+[A-Z]/.test(text)) return null;

  const entries: string[] = [];
  let current = '';
  let depth = 0;
  for (const char of text) {
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);

    if ((char === ',' || char === ';') && depth === 0) {
      entries.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  entries.push(current);

  const cleaned = entries
    .map((entry) => entry.replace(/\s+/g, ' ').trim().replace(/\.$/, ''))
    .filter(Boolean);

  if (cleaned.length < 2) return null;
  if (cleaned.some((entry) => entry.length > MAX_DIAGNOSIS_ENTRY_CHARS)) return null;
  return cleaned;
}

export interface SummarySection {
  label: string;
  text: string;
}

/**
 * Assemble a readable medical summary from the patient record when Heather's
 * generated topic summaries aren't available yet. Pulls from the clinical /
 * background narrative fields and the most recent AI care note.
 */
export function buildMedicalSummary(patient: Patient, interactions: AIInteraction[] = []): SummarySection[] {
  const p = patient.patientProfile;
  const ctx = parseContext(patient);
  const sections: SummarySection[] = [];

  const clinicalBits = [
    patient.diseasePhase && patient.diseasePhase !== 'unknown'
      ? `Disease phase: ${patient.diseasePhase.replace(/-/g, ' ')}`
      : null,
    clinicalDiagnosis(ctx.diagnosis) ? `Diagnosis: ${clinicalDiagnosis(ctx.diagnosis)}` : null,
    clinicalDiagnosis(ctx.primaryDiagnosis) && !clinicalDiagnosis(ctx.diagnosis)
      ? `Diagnosis: ${clinicalDiagnosis(ctx.primaryDiagnosis)}`
      : null,
  ].filter(Boolean);
  if (clinicalBits.length) sections.push({ label: 'Clinical status', text: clinicalBits.join(' · ') });

  // Fall back to the discharge narrative parsed at enrolment. It sat in
  // caseContext unread because this only ever looked at patientProfile, so a
  // freshly enrolled patient showed no background at all.
  const background =
    str(p?.backgroundInfo) ?? str(ctx.backgroundInfo) ?? str(ctx.briefNarrative);
  if (background) sections.push({ label: 'Background', text: background });
  if (str(p?.socialContext)) sections.push({ label: 'Social context', text: str(p?.socialContext)! });
  if (str(p?.familyInfo)) sections.push({ label: 'Family', text: str(p?.familyInfo)! });
  if (str(p?.emotionalState)) sections.push({ label: 'Emotional state', text: str(p?.emotionalState)! });
  if (str(p?.caseManagerNotes)) sections.push({ label: 'Case manager notes', text: str(p?.caseManagerNotes)! });
  if (str(p?.pastNeeds)) sections.push({ label: 'Past needs', text: str(p?.pastNeeds)! });

  const latestNote = [...interactions]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .find((i) => str(i.summary));
  if (latestNote) sections.push({ label: 'Most recent care note', text: str(latestNote.summary)! });

  return sections;
}
