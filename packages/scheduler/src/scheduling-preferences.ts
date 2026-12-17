/**
 * Scheduling preferences (no-migration data capture)
 * ==================================================
 * Homes for the two contact-timing factors that had nowhere to live, WITHOUT a
 * schema migration:
 *
 *   - Patient-requested call time  → stored in `patients.caseContext` (a JSON
 *     string) under a namespaced `contactTiming` key, merged so existing
 *     caseContext content is preserved.
 *   - Medication dose times        → NOT stored; derived from each medication's
 *     free-text `frequency` (e.g. "twice daily" → 08:00 / 20:00). Deriving keeps
 *     them in sync when meds change and needs no storage. An explicit override
 *     can still be saved in `contactTiming.medicationTimes`.
 *
 * The physician-request factor already has a home (an explicitly scheduled call
 * time) and is not handled here.
 *
 * All functions are pure (operate on the caseContext string) so they are unit-
 * testable; the DB read/write happens in the caller via patientRepository.
 */

const CONTACT_TIMING_KEY = 'contactTiming';

/** Block 12 (Call 0): coarse time-of-day the patient prefers, mapped to a clock time inside the calling window. */
export type PreferredTimeOfDay = 'morning' | 'midday' | 'afternoon' | 'evening';
export const PREFERRED_TIME_OF_DAY_TO_HHMM: Record<PreferredTimeOfDay, string> = {
  morning: '09:30',
  midday: '12:00',
  afternoon: '15:00',
  evening: '18:00',
};
/** Block 12: how often the patient says contact is okay ("daily is a lot for our patient population" — Jeanette). */
export type ContactFrequency = 'daily' | 'every_other_day' | 'twice_weekly' | 'weekly';
export const CONTACT_FREQUENCY_MAX_DAYS_PER_WEEK: Record<ContactFrequency, number> = {
  daily: 7,
  every_other_day: 4,
  twice_weekly: 2,
  weekly: 1,
};
export type PreferredChannel = 'voice' | 'sms' | 'either';

export interface ContactTimingPrefs {
  /** Patient-requested local call time, "HH:MM". */
  preferredCallTime?: string;
  /** Block 12: coarse time-of-day preference; resolved to preferredCallTime when set. */
  preferredTimeOfDay?: PreferredTimeOfDay;
  /** Block 12: voice vs text vs either. Recorded and surfaced; scheduling stays on the protocol's channel. */
  preferredChannel?: PreferredChannel;
  /** Block 12: how often contact is okay. Thins non-anchor call days when applied. */
  contactFrequency?: ContactFrequency;
  /** Block 12: the patient confirmed this number reaches them (ISO). */
  numberConfirmedAt?: string;
  /** Block 12: the patient agreed to save Heather's number (ISO). */
  savedHeatherContactAt?: string;
  /** Where the preferences came from — enrollment form, Call 0, or a later edit. */
  source?: 'enrollment' | 'call_0' | 'patient_edit';
  /** Patient-requested local window, ["HH:MM","HH:MM"]. */
  preferredCallWindow?: [string, string];
  /** Explicit medication dose times override, ["08:00","20:00"]. */
  medicationTimes?: string[];
  /** Free-text note (e.g. "prefers evenings, works days"). */
  note?: string;
  /** ISO timestamp of the last update. */
  updatedAt?: string;
}

/** Parse a caseContext string into an object, tolerating null / legacy plain text. */
function parseCaseContext(caseContext: string | null | undefined): Record<string, unknown> {
  if (!caseContext || !caseContext.trim()) return {};
  try {
    const parsed = JSON.parse(caseContext);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    // Valid JSON but not an object (e.g. a bare string/number) — preserve it.
    return { background: parsed };
  } catch {
    // Legacy non-JSON background text — preserve it so nothing is lost.
    return { background: caseContext };
  }
}

/** Read the patient's contact-timing preferences out of caseContext. */
export function readContactTimingPrefs(caseContext: string | null | undefined): ContactTimingPrefs {
  const obj = parseCaseContext(caseContext);
  const ct = obj[CONTACT_TIMING_KEY];
  return ct && typeof ct === 'object' && !Array.isArray(ct) ? (ct as ContactTimingPrefs) : {};
}

/**
 * Merge new contact-timing preferences into a caseContext string and return the
 * updated JSON string. Existing caseContext keys (and any previously-saved
 * contactTiming fields not being changed) are preserved.
 */
export function writeContactTimingPrefs(
  caseContext: string | null | undefined,
  prefs: ContactTimingPrefs,
  now: Date = new Date(),
): string {
  const obj = parseCaseContext(caseContext);
  const existing = readContactTimingPrefs(caseContext);
  const merged: ContactTimingPrefs = { ...existing, ...prefs, updatedAt: now.toISOString() };
  // Drop undefined so callers can leave fields unset without writing `undefined`.
  for (const k of Object.keys(merged) as (keyof ContactTimingPrefs)[]) {
    if (merged[k] === undefined) delete merged[k];
  }
  obj[CONTACT_TIMING_KEY] = merged;
  return JSON.stringify(obj);
}

/**
 * Derive likely local dose times from a medication's free-text frequency.
 * Conservative: returns [] when the frequency is unrecognized, so the reasoner
 * simply won't have a medication anchor rather than guessing wrongly.
 */
export function medicationTimesFromFrequency(frequency: string | null | undefined): string[] {
  const f = (frequency || '').toLowerCase();
  if (!f.trim()) return [];

  // Explicit "at bedtime" / qhs.
  if (/\bbed\s?time\b|\bqhs\b|\bnightly\b|\bat night\b/.test(f)) return ['21:00'];
  // Morning-only.
  if (/\bmorning\b|\bam\b|\bqam\b/.test(f) && !/\bevening\b|\bpm\b|\bnight\b/.test(f)) return ['09:00'];
  // Evening-only.
  if (/\bevening\b|\bpm\b|\bqpm\b/.test(f) && !/\bmorning\b|\bam\b/.test(f)) return ['20:00'];

  // Count-based frequencies.
  if (/\bonce\b|\bqd\b|\bdaily\b|\b1x\b|\bevery day\b/.test(f) && !/\btwice|three|thrice|2x|3x\b/.test(f))
    return ['09:00'];
  if (/\btwice\b|\bbid\b|\b2x\b|\btwo times\b/.test(f)) return ['08:00', '20:00'];
  if (/\bthree times\b|\bthrice\b|\btid\b|\b3x\b/.test(f)) return ['08:00', '14:00', '20:00'];
  if (/\bfour times\b|\bqid\b|\b4x\b/.test(f)) return ['08:00', '12:00', '16:00', '20:00'];

  return [];
}

/**
 * The medication dose times to feed the reasoner: an explicit saved override if
 * present, else the union derived from each active medication's frequency.
 */
export function resolveMedicationTimes(
  prefs: ContactTimingPrefs,
  medications: Array<{ frequency?: string | null; isActive?: boolean | null }>,
): string[] {
  if (prefs.medicationTimes?.length) return prefs.medicationTimes;
  const set = new Set<string>();
  for (const m of medications) {
    if (m.isActive === false) continue;
    for (const t of medicationTimesFromFrequency(m.frequency)) set.add(t);
  }
  return [...set].sort();
}

/**
 * Block 12: which Call-0 questions can be SKIPPED because the answer is already
 * on file (e.g. ED enrollment collects them in-form). Never double-ask.
 */
export function capturedContactPreferenceKeys(
  prefs: ContactTimingPrefs
): Array<'channel' | 'frequency' | 'timeOfDay' | 'numberConfirmed'> {
  const keys: Array<'channel' | 'frequency' | 'timeOfDay' | 'numberConfirmed'> = [];
  if (prefs.preferredChannel) keys.push('channel');
  if (prefs.contactFrequency) keys.push('frequency');
  if (prefs.preferredTimeOfDay || prefs.preferredCallTime || prefs.preferredCallWindow) keys.push('timeOfDay');
  if (prefs.numberConfirmedAt) keys.push('numberConfirmed');
  return keys;
}
