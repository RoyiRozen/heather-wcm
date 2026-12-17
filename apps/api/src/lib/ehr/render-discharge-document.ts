/**
 * Render DischargeFacts as the plain-text discharge document the existing
 * parser reads (close the loop, C3.4). Pure. The headings are the ones
 * parseDischargeSummaryText recognises ("Hospital:", "Diagnoses:", "Medications
 * to START:", "Discharge Instructions:", "Follow Up:"), so an EHR discharge
 * reaches the patient's caseContext through the same parser and the same
 * apply step as an uploaded file.
 *
 * Medication sections are rendered only when the caller allows them (demo org
 * only until the §11 item 8 product decision): they change what Heather says
 * about medicines.
 */
import type { DischargeFacts } from '../../../../../packages/common/src/discharge-facts-types';
import type { DischargeMedicationBucket } from '../discharge-upload-buckets';

function list(items: string[]): string {
  return items.map((item) => `- ${item}`).join('\n');
}

function medLine(med: DischargeFacts['medications'][number]): string {
  return med.sig ? `${med.name} — ${med.sig}` : med.name;
}

/** Structured medication buckets from the chart (new / changed / continued / stopped). */
export function medicationBucketsFromFacts(facts: DischargeFacts): Record<DischargeMedicationBucket, string[]> {
  const pick = (change: string) => facts.medications.filter((m) => m.change === change).map(medLine);
  return {
    medicationsToStart: pick('new'),
    medicationsToChange: pick('changed'),
    medicationsToContinue: pick('continued'),
    medicationsToStop: pick('stopped'),
  };
}

export function renderEhrDischargeDocument(facts: DischargeFacts, options: { includeMedications: boolean }): string {
  const lines: string[] = [];
  const name = [facts.patient.firstName, facts.patient.lastName].filter(Boolean).join(' ');
  if (name) lines.push(`Patient Name: ${name}`);
  if (facts.patient.mrn) lines.push(`MRN: ${facts.patient.mrn}`);
  if (facts.encounter.facilityLabel) lines.push(`Hospital: ${facts.encounter.facilityLabel}`);
  if (facts.encounter.dischargeAt) lines.push(`Discharge Date: ${facts.encounter.dischargeAt.slice(0, 10)}`);
  if (facts.diagnoses.length) lines.push('', 'Diagnoses:', list(facts.diagnoses.map((d) => d.text)));

  if (options.includeMedications) {
    const buckets = medicationBucketsFromFacts(facts);
    const sections: Array<[string, string[]]> = [
      ['Medications to START', buckets.medicationsToStart],
      ['Medications to CHANGE', buckets.medicationsToChange],
      ['Medications to CONTINUE', buckets.medicationsToContinue],
      ['Medications to STOP', buckets.medicationsToStop],
    ];
    for (const [heading, items] of sections) if (items.length) lines.push('', `${heading}:`, list(items));
  }

  const followUps = facts.orders
    .filter((o) => o.kind !== 'other')
    .map((o) => `${o.text}${o.performer ? ` — ${o.performer.label}` : ''}${o.dueBy ? ` (by ${o.dueBy.slice(0, 10)})` : ''}`);
  if (followUps.length) lines.push('', 'Follow Up:', list(followUps));

  const instructionText = facts.instructions.map((i) => i.text).filter((t): t is string => Boolean(t && t.trim()));
  if (instructionText.length) lines.push('', 'Discharge Instructions:', ...instructionText);
  return lines.join('\n').trim() + '\n';
}
