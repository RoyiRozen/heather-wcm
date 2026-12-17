/**
 * Paper facts (PAPER_FACTS, on by default): the shared contract (PLAN section 3.2).
 *
 * What a checked read of a patient's discharge papers keeps: every medicine with
 * its other names, signer, last dose given and purpose; the pharmacy; every
 * follow-up visit and referral with its own phone; the help numbers; other named
 * contacts. Stored as ONE key, `caseContext.dischargeSummary.paperFacts`, through
 * the existing chart write. Every value was found on a page by the page check
 * (`verify.ts`); the model's output is never stored as is.
 *
 * Pure: types, limits and the strict zod schema every reader uses before it
 * trusts stored JSON. Owner: the lead (Wave 0).
 */
import { z } from 'zod';

export const PAPER_FACTS_VERSION = 1 as const;

export type PaperMedicationAction = 'start' | 'change' | 'continue' | 'stop' | 'unknown';
export type PaperScheduleSlot = 'morning' | 'noon' | 'evening' | 'bedtime' | 'as_needed';
export type PaperFollowUpKind = 'visit' | 'referral';
export type PaperHelpPurpose =
  | 'questions' // "For Questions, Concerns, or Test Results Call", "Unit Phone Number", "Questions about this visit? Call ..."
  | 'hospital_main'
  | 'patient_services'
  | 'care_coordination' // "Care Coordination/Social Work"
  | 'other';

export const PAPER_MEDICATION_ACTIONS: readonly PaperMedicationAction[] = ['start', 'change', 'continue', 'stop', 'unknown'];
export const PAPER_SCHEDULE_SLOTS: readonly PaperScheduleSlot[] = ['morning', 'noon', 'evening', 'bedtime', 'as_needed'];
export const PAPER_FOLLOW_UP_KINDS: readonly PaperFollowUpKind[] = ['visit', 'referral'];
export const PAPER_HELP_PURPOSES: readonly PaperHelpPurpose[] = [
  'questions',
  'hospital_main',
  'patient_services',
  'care_coordination',
  'other',
];

export interface PaperMedication {
  name: string; // as printed: "sacubitril-valsartan"
  strength?: string; // as printed: "24-26 MG Tablet"
  commonNames: string[]; // "Commonly known as" / bracketed name: ["Entresto"]; may be empty
  action: PaperMedicationAction;
  instructions?: string; // "Take 1 tablet by mouth 2 Times a Day."
  schedule?: PaperScheduleSlot[]; // from the page reader's "Schedule:" line only (section 3.3)
  duration?: string; // "for 30 days"
  purpose?: string; // "For: Cardiac Failure" -> "Cardiac Failure"
  signedBy?: string; // "Signed by: Manish A Parikh" -> "Manish A Parikh"
  lastGiven?: { dose?: string; at?: string }; // "1 tablet", "September 14, 2026 9:03 AM" (as printed)
  whatChanged?: string; // "when to take this"
  note?: string; // "You were taking this medication differently than prescribed."
  pharmacyName?: string; // set when a pharmacy block lists this medicine
  pages: number[]; // set by the page check, never by the model
}

export interface PaperPharmacy {
  name: string;
  address?: string;
  phone?: string; // 10 digits as printed, e.g. "718-513-6644"
  medications: string[]; // names as printed in the block, each one a kept PaperMedication name
  pages: number[];
}

export interface PaperFollowUp {
  kind: PaperFollowUpKind;
  title?: string; // "Follow Up Visit with Manish A Parikh", "Referral to Surgery"
  provider?: string; // "Manish A Parikh", "Weill Cornell Surgery"
  department?: string; // "Vascular And Endovascular Surgery", "Geriatric Medicine"
  place?: string; // "NYP Center for Community Health Cardiology"
  address?: string;
  phone?: string; // the office's number only; never the patient's own number
  date?: string; // YYYY-MM-DD, only when one printed line holds its month, day and year
  time?: string; // "10:00 AM"
  window?: string; // "in 1 to 2 weeks" when there is no date
  reason?: string; // "Aortic Aneurysm"
  notes: string[]; // short printed notes, max 3, each max 200 chars
  pages: number[];
}

export interface PaperHelpContact {
  purpose: PaperHelpPurpose;
  label: string; // as printed: "Unit Phone Number", "Main", "Patient Services"
  phone: string;
  pages: number[];
}

export interface PaperOtherContact {
  name: string; // "Olga Katcher MD"
  place?: string; // "Maimonades"
  phone: string;
  pages: number[];
}

export type PaperFactsLeftOutKey =
  | 'medicine'
  | 'medicineField'
  | 'pharmacy'
  | 'followUp'
  | 'followUpField'
  | 'helpContact'
  | 'otherContact'
  | 'trapPhone';

export const PAPER_FACTS_LEFT_OUT_KEYS: readonly PaperFactsLeftOutKey[] = [
  'medicine',
  'medicineField',
  'pharmacy',
  'followUp',
  'followUpField',
  'helpContact',
  'otherContact',
  'trapPhone',
];

export interface DischargePaperFacts {
  version: typeof PAPER_FACTS_VERSION;
  source: 'enrollment_scan' | 'upload';
  readAt: string; // ISO timestamp of the read
  medications: PaperMedication[]; // page order
  pharmacies: PaperPharmacy[];
  followUps: PaperFollowUp[]; // page order
  helpContacts: PaperHelpContact[];
  otherContacts: PaperOtherContact[];
  /** Counts of values the page check dropped, by kind. Counts only, never values. */
  leftOut: Record<PaperFactsLeftOutKey, number>;
}

/** Limits the page check enforces (section 3.2). Over a limit: keep page order, count the rest in leftOut. */
export const PAPER_FACTS_LIMITS = {
  medications: 40,
  pharmacies: 5,
  followUps: 20,
  helpContacts: 10,
  otherContacts: 10,
  /** A trimmed string longer than this is dropped and counted, never cut. */
  stringMaxChars: 200,
  commonNamesPerMedicine: 3,
  notesPerFollowUp: 3,
} as const;

/** A leftOut record with every key at zero. */
export function emptyPaperFactsLeftOut(): Record<PaperFactsLeftOutKey, number> {
  return {
    medicine: 0,
    medicineField: 0,
    pharmacy: 0,
    followUp: 0,
    followUpField: 0,
    helpContact: 0,
    otherContact: 0,
    trapPhone: 0,
  };
}

// ============================================================================
// The strict schema (every reader runs it before trusting stored JSON)
// ============================================================================

/** A trimmed, non-empty string of at most 200 characters. */
const text = z
  .string()
  .min(1)
  .max(PAPER_FACTS_LIMITS.stringMaxChars)
  .refine((s) => s === s.trim(), { message: 'not trimmed' });

const pages = z.array(z.number().int().positive()).max(200);

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const isoTimestamp = z
  .string()
  .min(10)
  .max(40)
  .refine((s) => !Number.isNaN(Date.parse(s)), { message: 'not a timestamp' });

const count = z.number().int().nonnegative();

/**
 * A phone as printed: digits, spaces, parentheses, dots and hyphens with an
 * optional leading +, and 10 digits after a leading 1 is dropped. Never a
 * letter, so no words can ride in a phone field.
 */
const phone = z
  .string()
  .min(10)
  .max(40)
  .regex(/^\+?[\d\s().-]+$/)
  .refine(
    (s) => {
      const digits = s.replace(/\D/g, '');
      return digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
    },
    { message: 'not a 10-digit phone' }
  );

export const PaperMedicationSchema = z
  .object({
    name: text,
    strength: text.optional(),
    commonNames: z.array(text).max(PAPER_FACTS_LIMITS.commonNamesPerMedicine),
    action: z.enum(['start', 'change', 'continue', 'stop', 'unknown']),
    instructions: text.optional(),
    schedule: z.array(z.enum(['morning', 'noon', 'evening', 'bedtime', 'as_needed'])).max(5).optional(),
    duration: text.optional(),
    purpose: text.optional(),
    signedBy: text.optional(),
    lastGiven: z.object({ dose: text.optional(), at: text.optional() }).strict().optional(),
    whatChanged: text.optional(),
    note: text.optional(),
    pharmacyName: text.optional(),
    pages,
  })
  .strict();

export const PaperPharmacySchema = z
  .object({
    name: text,
    address: text.optional(),
    phone: phone.optional(),
    medications: z.array(text).max(PAPER_FACTS_LIMITS.medications),
    pages,
  })
  .strict();

export const PaperFollowUpSchema = z
  .object({
    kind: z.enum(['visit', 'referral']),
    title: text.optional(),
    provider: text.optional(),
    department: text.optional(),
    place: text.optional(),
    address: text.optional(),
    phone: phone.optional(),
    date: isoDate.optional(),
    time: text.optional(),
    window: text.optional(),
    reason: text.optional(),
    notes: z.array(text).max(PAPER_FACTS_LIMITS.notesPerFollowUp),
    pages,
  })
  .strict();

export const PaperHelpContactSchema = z
  .object({
    purpose: z.enum(['questions', 'hospital_main', 'patient_services', 'care_coordination', 'other']),
    label: text,
    phone: phone,
    pages,
  })
  .strict();

export const PaperOtherContactSchema = z
  .object({
    name: text,
    place: text.optional(),
    phone: phone,
    pages,
  })
  .strict();

export const DischargePaperFactsSchema = z
  .object({
    version: z.literal(PAPER_FACTS_VERSION),
    source: z.enum(['enrollment_scan', 'upload']),
    readAt: isoTimestamp,
    medications: z.array(PaperMedicationSchema).max(PAPER_FACTS_LIMITS.medications),
    pharmacies: z.array(PaperPharmacySchema).max(PAPER_FACTS_LIMITS.pharmacies),
    followUps: z.array(PaperFollowUpSchema).max(PAPER_FACTS_LIMITS.followUps),
    helpContacts: z.array(PaperHelpContactSchema).max(PAPER_FACTS_LIMITS.helpContacts),
    otherContacts: z.array(PaperOtherContactSchema).max(PAPER_FACTS_LIMITS.otherContacts),
    leftOut: z
      .object({
        medicine: count,
        medicineField: count,
        pharmacy: count,
        followUp: count,
        followUpField: count,
        helpContact: count,
        otherContact: count,
        trapPhone: count,
      })
      .strict(),
  })
  .strict();

/** True when the value passes the strict schema. Never throws. */
export function isDischargePaperFacts(value: unknown): value is DischargePaperFacts {
  return DischargePaperFactsSchema.safeParse(value).success;
}
