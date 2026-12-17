/**
 * Enrollment: the fields Heather answers from on the call that the discharge
 * papers did not fill. After an upload or a photo scan the page lists them in a
 * "Needs your input" box so the nurse can type them in before Proceed (on the
 * ED tile the form has no other place for the clinical ones).
 *
 * The list is taken ONCE, right after the papers are read, so a field stays in
 * the box (marked filled) while the nurse types instead of vanishing on the
 * first keystroke. Phone and date of birth are not here: the Core Record form
 * after Proceed already asks for them. Pure: no React, no network.
 */

export type HeatherFieldKey = 'diagnosis' | 'followUpAppointments' | 'warningSymptoms' | 'medicationsInput';

export interface HeatherField {
  key: HeatherFieldKey;
  label: string;
  hint: string;
  kind: 'text' | 'lines';
  placeholder?: string;
}

/** In the order a nurse reads the papers. */
export const HEATHER_FIELDS: readonly HeatherField[] = [
  {
    key: 'diagnosis',
    label: 'Diagnosis',
    hint: 'What the papers say the visit was for.',
    kind: 'text',
    placeholder: 'e.g. Urinary tract infection',
  },
  {
    key: 'medicationsInput',
    label: 'Medicines',
    hint: 'One per line, with the strength and how to take it.',
    kind: 'lines',
    placeholder: 'e.g. nitrofurantoin 100 mg, 1 capsule twice daily for 5 days',
  },
  {
    key: 'followUpAppointments',
    label: 'Follow-up',
    hint: 'Who to see and when, one per line.',
    kind: 'lines',
    placeholder: 'e.g. Primary care doctor within 1 week',
  },
  {
    key: 'warningSymptoms',
    label: 'Warning signs',
    hint: 'When to come back or call 911, one per line.',
    kind: 'lines',
    placeholder: 'e.g. Fever over 101 F',
  },
];

export function isBlankValue(value: string | null | undefined): boolean {
  return !value || value.trim().length === 0;
}

/** The Heather fields still blank in this form, in display order. */
export function missingHeatherFields(form: Partial<Record<HeatherFieldKey, string>>): HeatherFieldKey[] {
  return HEATHER_FIELDS.filter((field) => isBlankValue(form[field.key])).map((field) => field.key);
}
