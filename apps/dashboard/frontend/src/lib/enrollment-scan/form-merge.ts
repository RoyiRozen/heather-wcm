/**
 * Enrollment scan: merging a result into the enrollment form (PLAN section 3.16).
 * Owner: Agent E. Pure: no I/O, no clock, no React. The page passes its own
 * `mergeAutofillIntoForm` (which stays in the page file) as `opts.merge`.
 *
 * Holds PHI only in its arguments and return values; never log them.
 */
import type {
  EdDiagnosisKey,
  ProtocolTileId,
  ScanEditedSections,
  ScanResult,
  ScanSourceKey,
} from '../../api/enrollment-scans';

/** Which form fields each part of the papers fills (provenance for "Auto-filled from page N"). */
export const SOURCE_FIELDS: Record<ScanSourceKey, readonly string[]> = {
  name: ['firstName', 'lastName'], mrn: ['mrn'], dob: ['dob'], sex: ['sex'],
  admissionDate: ['admissionDate'], dischargeDate: ['dischargeDate', 'baselineWeightAsOf'],
  diagnosis: ['diagnosis', 'comorbidities'], medications: ['medicationsInput'],
  followUps: ['followUpAppointments'], warningSigns: ['warningSymptoms'], allergies: ['allergies'],
  hospital: ['careTeamContact'], attending: ['careTeamContact'],
  weight: ['baselineWeightLbs', 'baselineWeightAsOf'], fluidLimit: ['fluidTargetMl'],
  sodiumLimit: ['sodiumTargetMg'], ejectionFraction: ['lvefPercent', 'hfType'],
  nyhaClass: ['nyhaClass'], instructions: ['dischargeInstructions', 'briefNarrative'],
};

function isBlankValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/**
 * Merge a scan result into the form.
 *
 * 1. Every key in `autoFilledKeys` goes back to its `initial` value first: those
 *    hold untouched values from an earlier read (the page's `updateField` removes
 *    a key the person edits), so a new read replaces them, and a value the new
 *    read no longer has goes back to blank.
 * 2. `merge(base, result.suggestions)` fills blank fields only.
 * 3. Date of birth and admission date when still blank, sex when still ''. Never phone.
 */
export function applyScanResultToForm<F extends Record<string, unknown>>(
  current: F,
  result: ScanResult,
  opts: { autoFilledKeys: ReadonlySet<keyof F>; initial: F; merge: (form: F, suggestions: ScanResult['suggestions']) => F }
): { form: F; filledKeys: Array<keyof F>; pagesByField: Partial<Record<keyof F, number[]>> } {
  const base: F = { ...current };
  for (const key of opts.autoFilledKeys) {
    if (key in opts.initial) base[key] = opts.initial[key];
  }

  const merged: F = { ...opts.merge(base, result.suggestions) };
  const writable = merged as Record<string, unknown>;
  const demographics = result.demographics;
  if ('dob' in writable && demographics.dob && isBlankValue(writable.dob)) writable.dob = demographics.dob;
  if ('admissionDate' in writable && demographics.admissionDate && isBlankValue(writable.admissionDate)) {
    writable.admissionDate = demographics.admissionDate;
  }
  if ('sex' in writable && demographics.sex && writable.sex === '') writable.sex = demographics.sex;
  // Never phone: the number on the papers is offered as a chip, not filled.
  if ('phone' in writable) writable.phone = base.phone;

  const filledKeys = (Object.keys(merged) as Array<keyof F>).filter((key) => merged[key] !== base[key]);

  const pagesByField: Partial<Record<keyof F, number[]>> = {};
  const sourceEntries = Object.entries(result.sources) as Array<[ScanSourceKey, number[] | undefined]>;
  for (const key of filledKeys) {
    const pages = new Set<number>();
    for (const [source, sourcePages] of sourceEntries) {
      if (!sourcePages || !SOURCE_FIELDS[source]?.includes(String(key))) continue;
      sourcePages.forEach((page) => pages.add(page));
    }
    if (pages.size > 0) pagesByField[key] = Array.from(pages).sort((a, b) => a - b);
  }

  return { form: merged, filledKeys, pagesByField };
}

/** Nothing is filled in while the papers may be from more than one patient, until the nurse confirms. */
export function shouldWithhold(result: ScanResult, confirmedSamePatient: boolean): boolean {
  return result.identity.mixedPapers && !confirmedSamePatient;
}

/**
 * Which hints to offer. The protocol hint only for a tile the user can see
 * (`visibleProtocolIds` null means both) that is not already selected; the ED
 * diagnosis hint only on the ED lane, never on wound care, and not when that
 * diagnosis is already chosen.
 */
export function visibleHints(result: ScanResult, ctx: {
  visibleProtocolIds: ReadonlySet<string> | null; selectedProtocol: string;
  isEdEnrollment: boolean; isWoundCare: boolean; edDiagnosis: string;
}): { protocol: ProtocolTileId | null; edDiagnosis: EdDiagnosisKey | null } {
  const protocolHint = result.hints.protocol;
  const protocol =
    protocolHint &&
    (ctx.visibleProtocolIds === null || ctx.visibleProtocolIds.has(protocolHint)) &&
    ctx.selectedProtocol !== protocolHint
      ? protocolHint
      : null;

  const diagnosisHint = result.hints.edDiagnosis;
  const edDiagnosis =
    diagnosisHint && ctx.isEdEnrollment && !ctx.isWoundCare && ctx.edDiagnosis !== diagnosisHint
      ? diagnosisHint
      : null;

  return { protocol, edDiagnosis };
}

/** The name the nurse typed herself (not blank, not auto-filled), for the typed-name check. */
export function typedNameForExtract<F extends { firstName: string; lastName: string }>(
  form: F, autoFilledKeys: ReadonlySet<keyof F>
): { typedFirstName?: string; typedLastName?: string } {
  const typed: { typedFirstName?: string; typedLastName?: string } = {};
  const first = form.firstName.trim();
  const last = form.lastName.trim();
  if (first && !autoFilledKeys.has('firstName')) typed.typedFirstName = first;
  if (last && !autoFilledKeys.has('lastName')) typed.typedLastName = last;
  return typed;
}

export interface ScanSectionValues {
  followUpAppointments: string; medicationsInput: string; warningSymptoms: string; allergies: string; diagnosis: string;
}

/** The five sections attach can leave out, as they stand in the form. */
export function scanSectionValues(form: ScanSectionValues): ScanSectionValues {
  return {
    followUpAppointments: form.followUpAppointments,
    medicationsInput: form.medicationsInput,
    warningSymptoms: form.warningSymptoms,
    allergies: form.allergies,
    diagnosis: form.diagnosis,
  };
}

/**
 * Sections the nurse changed since the scan was merged (trimmed comparison; a
 * field the scan left blank and she then filled counts as edited).
 */
export function editedSectionsSince(atMerge: ScanSectionValues, now: ScanSectionValues): ScanEditedSections {
  const changed = (key: keyof ScanSectionValues) => (atMerge[key] ?? '').trim() !== (now[key] ?? '').trim();
  return {
    followUps: changed('followUpAppointments'),
    medications: changed('medicationsInput'),
    warningSigns: changed('warningSymptoms'),
    allergies: changed('allergies'),
    diagnosis: changed('diagnosis'),
  };
}

const SECTION_FIELDS: ReadonlyArray<[keyof ScanEditedSections, keyof ScanSectionValues]> = [
  ['followUps', 'followUpAppointments'],
  ['medications', 'medicationsInput'],
  ['warningSigns', 'warningSymptoms'],
  ['allergies', 'allergies'],
  ['diagnosis', 'diagnosis'],
];

/**
 * Sections that already held the nurse's own value when a read was merged.
 * The merge fills only blank or auto-filled fields, so her value survives it
 * and `editedSectionsSince` (which compares against the form right after the
 * merge) would call it unedited. A section counts here when its field was not
 * blank before the merge, was not an untouched auto-filled value from an
 * earlier read, and was not filled by this merge.
 */
export function preexistingSections(
  formBeforeMerge: ScanSectionValues,
  filledKeys: ReadonlyArray<string | number | symbol>,
  autoFilledBefore: ReadonlySet<string | number | symbol> = new Set()
): ScanEditedSections {
  const filled = new Set(filledKeys);
  const own = (key: keyof ScanSectionValues) =>
    !isBlankValue(formBeforeMerge[key]) && !filled.has(key) && !autoFilledBefore.has(key);
  const sections = {} as ScanEditedSections;
  for (const [section, key] of SECTION_FIELDS) sections[section] = own(key);
  return sections;
}

/** Section by section OR of two edited-section sets (the sticky flags and the edits since the merge). */
export function mergeEditedSections(a: ScanEditedSections, b: ScanEditedSections | null): ScanEditedSections {
  const sections = {} as ScanEditedSections;
  for (const [section] of SECTION_FIELDS) sections[section] = Boolean(a[section]) || Boolean(b?.[section]);
  return sections;
}

/** Fields that carry the scan's own copy of the follow-ups and the diagnosis. */
export const STALE_COPY_FIELDS = ['briefNarrative', 'dischargeInstructions', 'comorbidities'] as const;

/**
 * Still-auto-filled fields cleared whole when the nurse edits a section after a
 * read, so the scan's old copy is not sent at enrollment:
 * - diagnosis: the narrative and the comorbidities (both restate the diagnosis);
 * - follow-ups: the narrative only (the instructions lose just their follow-up
 *   lines, see `staleCopyOnEdit`; the comorbidities have nothing to do with it).
 * Never a field she typed or edited (not auto-filled).
 */
export function staleCopyKeysOnEdit(
  editedField: string | number | symbol,
  autoFilledKeys: ReadonlySet<string | number | symbol>
): Array<'briefNarrative' | 'comorbidities'> {
  const keys: Array<'briefNarrative' | 'comorbidities'> =
    editedField === 'diagnosis'
      ? ['briefNarrative', 'comorbidities']
      : editedField === 'followUpAppointments'
        ? ['briefNarrative']
        : [];
  return keys.filter((key) => autoFilledKeys.has(key));
}

const FOLLOW_UP_LINE_PREFIX = 'Follow-up: ';

/** The instruction text without its "Follow-up: " lines (as the server strips them at attach). */
export function withoutFollowUpLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.startsWith(FOLLOW_UP_LINE_PREFIX))
    .join('\n');
}

type StaleCopyForm = { briefNarrative: string; dischargeInstructions: string; comorbidities: string };

/**
 * Applies `staleCopyKeysOnEdit` to the form right after the nurse's edit, and
 * on a follow-up edit drops only the "Follow-up: " lines from a still
 * auto-filled `dischargeInstructions` (back to its initial value when nothing
 * is left). `noLongerAuto` lists the fields that went back to their initial
 * value. Returns the same form when nothing changes.
 */
export function staleCopyOnEdit<F extends StaleCopyForm>(
  form: F,
  editedField: string | number | symbol,
  autoFilledKeys: ReadonlySet<string | number | symbol>,
  initial: F
): { form: F; noLongerAuto: Array<keyof StaleCopyForm> } {
  const clear = staleCopyKeysOnEdit(editedField, autoFilledKeys);
  const noLongerAuto: Array<keyof StaleCopyForm> = [...clear];
  let next: F = form;
  for (const key of clear) {
    if (next[key] !== initial[key]) next = { ...next, [key]: initial[key] };
  }
  if (editedField === 'followUpAppointments' && autoFilledKeys.has('dischargeInstructions')) {
    const stripped = withoutFollowUpLines(form.dischargeInstructions);
    if (stripped !== form.dischargeInstructions) {
      if (stripped.trim() === '') {
        next = { ...next, dischargeInstructions: initial.dischargeInstructions };
        noLongerAuto.push('dischargeInstructions');
      } else {
        next = { ...next, dischargeInstructions: stripped };
      }
    }
  }
  return { form: next, noLongerAuto };
}

/**
 * The scan's fill is gone (Start over, scan removed or expired, or every page
 * removed after a read): still-auto-filled fields go back to their initial
 * value, and the phone goes back to blank when it still holds the number taken
 * from the papers (Use this number). Nothing the nurse typed is touched.
 */
export function formAfterScanFillGone<F extends { phone: string }>(
  form: F,
  autoFilledKeys: Iterable<keyof F>,
  initial: F,
  phoneFromPapers: { value: string } | null
): F {
  const next: F = { ...form };
  for (const key of autoFilledKeys) next[key] = initial[key];
  if (phoneFromPapers && form.phone === phoneFromPapers.value) next.phone = initial.phone;
  return next;
}

/**
 * The read's values have to come out of the form although the scan is still
 * there: a result was showing, it is gone now, and no page is left (the nurse
 * removed every page after a read). A result cleared by a retake or a new page
 * keeps its values until the next read replaces them.
 */
export function scanFillGoneWithoutScan(prev: { hadResult: boolean }, now: { hasResult: boolean; activeCount: number }): boolean {
  return prev.hadResult && !now.hasResult && now.activeCount === 0;
}
