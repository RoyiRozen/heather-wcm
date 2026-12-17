/**
 * Paper facts: the nurse wins (PLAN section 3.5). Pure. Called at attach after
 * stripEditedSections and before the one chart write.
 * Owner: Agent A (Wave 1).
 *
 * - Medicines edited on the form: a paper medicine stays only when its name or
 *   one of its other names is in one of the nurse's medicine lines; its action
 *   comes from that line's START or STOP suffix, and with no suffix the
 *   papers' CHANGE or CONTINUE stays (a START or STOP from the papers becomes
 *   unknown). Each pharmacy's list is cut to the medicines kept.
 * - Follow-ups edited: the paper follow-ups go (the nurse's list is what Heather
 *   reads). Help numbers, other contacts and pharmacies stay: the form cannot
 *   edit them.
 * - The patient's own number is dropped everywhere and counted in
 *   leftOut.trapPhone.
 * The nurse's edits are not page-check drops, so they add nothing to leftOut.
 * Inputs are never mutated.
 */
import { foldText, hasPhrase } from '../enrollment-scan/text-match';
import type { ScanEditedSections } from '../enrollment-scan/types';
import type { DischargePaperFacts, PaperMedication, PaperMedicationAction } from './types';
import { isDoseFormName, phoneKey } from './verify';

export interface PaperFactsEdits {
  /** Sections the nurse edited on the enrollment form. */
  edited: ScanEditedSections | undefined;
  /** The nurse's medicine lines (the new patient's caseContext.medications, one line each). */
  nurseMedicationLines: string[];
  /** The patient's own phone numbers: dropped from the paper facts, counted in leftOut.trapPhone. */
  patientPhones: string[];
}

/**
 * The suffixes composeMedicationsText (PatientEnrollmentPage.tsx) writes: a
 * space, an em dash, a space and the word, at the end of the line. Any other
 * wording counts as no suffix.
 */
const STOP_SUFFIX_RE = /\s\u2014\sSTOP\s*$/i;
const START_SUFFIX_RE = /\s\u2014\sSTART\s*$/i;

function suffixAction(line: string): 'start' | 'stop' | null {
  if (STOP_SUFFIX_RE.test(line)) return 'stop';
  if (START_SUFFIX_RE.test(line)) return 'start';
  return null;
}

/**
 * The nurse's line that names this medicine, or null. Only its name or one of
 * its other names counts, each as a whole-word phrase, and never a unit or
 * dose-form word ("aspirin 81 mg tablet" never matches a medicine through "Tablet").
 */
function nurseLineFor(med: PaperMedication, lines: readonly string[]): string | null {
  const names = [med.name, ...med.commonNames].filter((n) => foldText(n).length > 0 && !isDoseFormName(n));
  for (const line of lines) {
    const folded = foldText(line);
    if (names.some((n) => hasPhrase(folded, n))) return line;
  }
  return null;
}

function actionAfterEdit(papers: PaperMedicationAction, line: string): PaperMedicationAction {
  const suffix = suffixAction(line);
  if (suffix) return suffix;
  return papers === 'change' || papers === 'continue' ? papers : 'unknown';
}

/** The paper facts cut down by the nurse's edits and the patient's own number. Null when nothing survives. */
export function applyEditsToPaperFacts(facts: DischargePaperFacts, edits: PaperFactsEdits): DischargePaperFacts | null {
  const out: DischargePaperFacts = structuredClone(facts);
  const edited = edits.edited ?? {};

  if (edited.medications === true) {
    const lines = (edits.nurseMedicationLines ?? [])
      .flatMap((l) => (typeof l === 'string' ? l.split(/\r?\n/) : []))
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const kept: PaperMedication[] = [];
    for (const med of out.medications) {
      const line = nurseLineFor(med, lines);
      if (line === null) continue;
      kept.push({ ...med, action: actionAfterEdit(med.action, line) });
    }
    out.medications = kept;
    const keptNames = new Set(kept.map((m) => m.name));
    out.pharmacies = out.pharmacies.map((p) => ({ ...p, medications: p.medications.filter((n) => keptNames.has(n)) }));
  }

  if (edited.followUps === true) out.followUps = [];

  const own = new Set((edits.patientPhones ?? []).map(phoneKey).filter((k): k is string => k !== null));
  if (own.size > 0) {
    const isOwn = (phone: string | undefined): boolean => {
      const key = phoneKey(phone);
      return key !== null && own.has(key);
    };
    let dropped = 0;
    out.followUps = out.followUps.map((f) => {
      if (!isOwn(f.phone)) return f;
      dropped += 1;
      const rest = { ...f };
      delete rest.phone;
      return rest;
    });
    out.pharmacies = out.pharmacies.map((p) => {
      if (!isOwn(p.phone)) return p;
      dropped += 1;
      const rest = { ...p };
      delete rest.phone;
      return rest;
    });
    const help = out.helpContacts.filter((h) => !isOwn(h.phone));
    const others = out.otherContacts.filter((o) => !isOwn(o.phone));
    dropped += out.helpContacts.length - help.length + (out.otherContacts.length - others.length);
    out.helpContacts = help;
    out.otherContacts = others;
    out.leftOut = { ...out.leftOut, trapPhone: out.leftOut.trapPhone + dropped };
  }

  const kept =
    out.medications.length + out.pharmacies.length + out.followUps.length + out.helpContacts.length + out.otherContacts.length;
  return kept > 0 ? out : null;
}
