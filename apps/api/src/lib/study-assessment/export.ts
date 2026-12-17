/**
 * The study export (WS-C, PLAN 6.3.4): one CSV row per recorded answer, for
 * study staff. Columns: participant id (the patient's record id, never a name),
 * timepoint, domain, kind, likert (1 to 5, "na", or blank for an open item),
 * the answer words, and when it was recorded. Phone-number-shaped digit runs in
 * the words are replaced, so the file carries no names or numbers beyond the
 * answers themselves. Pure.
 */
import type { StudyAssessmentExportRow, StudyDomain, StudyItemKind, StudyTimepoint } from './types';

export const STUDY_EXPORT_COLUMNS = ['participant_id', 'timepoint', 'domain', 'kind', 'likert', 'words', 'recorded_at'] as const;

/** A row as the repository returns it (only the fields the export reads). */
export interface StudyAssessmentRowForExport {
  patientId: string;
  timepoint: string;
  domain: number;
  kind: string;
  likert: number | null;
  likertNa: boolean;
  words: string | null;
  createdAt: Date;
}

/** 7 or more digits in a row (spaces, dashes, dots and brackets allowed between): a phone number, never exported. */
const PHONE_LIKE = /(?:\+?\d[\s().-]*){7,}/g;

export function toExportRow(row: StudyAssessmentRowForExport): StudyAssessmentExportRow {
  return {
    participantId: row.patientId,
    timepoint: row.timepoint as StudyTimepoint,
    domain: row.domain as StudyDomain,
    kind: row.kind as StudyItemKind,
    likert: row.kind === 'likert' ? (row.likertNa ? 'na' : ((row.likert ?? '') as StudyAssessmentExportRow['likert'])) : '',
    words: (row.words ?? '').replace(PHONE_LIKE, '[number removed]').replace(/\s+/g, ' ').trim(),
    recordedAt: row.createdAt.toISOString(),
  };
}

function csvCell(value: string | number): string {
  // A cell that starts like a spreadsheet formula is read as text, never run.
  const raw = String(value);
  const text = /^[=+\-@\t]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function buildStudyAssessmentCsv(rows: readonly StudyAssessmentRowForExport[]): string {
  const lines = [STUDY_EXPORT_COLUMNS.join(',')];
  for (const row of rows.map(toExportRow)) {
    lines.push(
      [row.participantId, row.timepoint, row.domain, row.kind, row.likert, row.words, row.recordedAt].map(csvCell).join(',')
    );
  }
  return `${lines.join('\n')}\n`;
}
