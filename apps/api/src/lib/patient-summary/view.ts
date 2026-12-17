/**
 * Patient summary rows → what the dashboard shows (the "Visit summaries"
 * queue and the patient profile card). The text the patient gets (or got),
 * the check codes, and for each bullet the transcript lines and facts it
 * cites. Pure.
 */
import { CHECK_CODES, type CheckCode, type CheckFinding } from '../../../../../packages/triage/src/patient-summary/types';
import { PATIENT_SUMMARY_COPY } from '../../../../../packages/triage/src/patient-summary/copy';
import type { PatientSummaryRow } from '../../../../../packages/triage/src/patient-summary/store';

export interface PatientSummaryItemView {
  section: 'talkedAbout' | 'toDo' | 'watchFor';
  index: number;
  text: string;
  codes: CheckCode[];
  turns: Array<{ n: number; role: 'patient' | 'heather'; text: string }>;
  facts: Array<{ id: string; text: string }>;
}

export interface PatientSummaryView {
  id: string;
  patientId: string;
  patientName: string | null;
  status: string;
  mode: string;
  testCall: boolean;
  createdAt: string;
  conversationEndedAt: string | null;
  draftedAt: string | null;
  expiresAt: string | null;
  /** What the patient gets: the reviewer's edit when there is one, else the draft. */
  text: string | null;
  draftText: string | null;
  edited: boolean;
  codes: CheckCode[];
  /** Codes not tied to one bullet (the whole text, the red-flag fact). */
  textCodes: CheckCode[];
  redFlag: boolean;
  readingGrade: number | null;
  items: PatientSummaryItemView[];
  reviewerAction: string | null;
  reviewerReason: string | null;
  reviewerNote: string | null;
  reviewedAt: string | null;
  sentAt: string | null;
  deliveryStatus: string | null;
  skipReason: string | null;
  failCode: string | null;
  /** False until a clinician signs the fixed wording (copy.ts reviewedBy). */
  wordingReviewed: boolean;
}

function iso(d: Date | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

function asCodes(value: unknown): CheckCode[] {
  if (!Array.isArray(value)) return [];
  return CHECK_CODES.filter((c) => value.includes(c));
}

interface StoredItem {
  text?: unknown;
  turns?: unknown;
  refs?: unknown;
}

interface StoredDraft {
  talkedAbout?: StoredItem[];
  toDo?: StoredItem[];
  watchFor?: StoredItem[];
  evidence?: { turns?: Array<{ n: number; role: 'patient' | 'heather'; text: string }>; facts?: Array<{ id: string; text: string }> };
}

export function buildPatientSummaryView(row: PatientSummaryRow, patientName: string | null): PatientSummaryView {
  const draft = (row.draft ?? {}) as StoredDraft;
  const findings = (Array.isArray(row.findings) ? row.findings : []) as unknown as CheckFinding[];
  const turnsByN = new Map((draft.evidence?.turns ?? []).map((t) => [t.n, t]));
  const factsById = new Map((draft.evidence?.facts ?? []).map((f) => [f.id, f]));

  const items: PatientSummaryItemView[] = [];
  for (const section of ['talkedAbout', 'toDo', 'watchFor'] as const) {
    (draft[section] ?? []).forEach((raw, index) => {
      const turns = Array.isArray(raw.turns) ? (raw.turns as number[]) : [];
      const refs = Array.isArray(raw.refs) ? (raw.refs as string[]) : [];
      items.push({
        section,
        index,
        text: typeof raw.text === 'string' ? raw.text : '',
        codes: CHECK_CODES.filter((c) => findings.some((f) => f.code === c && f.section === section && f.item === index)),
        turns: turns.map((n) => turnsByN.get(n)).filter((t): t is NonNullable<typeof t> => !!t),
        facts: refs.map((r) => factsById.get(r)).filter((f): f is NonNullable<typeof f> => !!f),
      });
    });
  }
  const textCodes = CHECK_CODES.filter((c) => findings.some((f) => f.code === c && (f.section === 'text' || f.item === undefined)));

  return {
    id: row.id,
    patientId: row.patientId,
    patientName,
    status: row.status,
    mode: row.mode,
    testCall: row.testCall,
    createdAt: iso(row.createdAt)!,
    conversationEndedAt: iso(row.conversationEndedAt),
    draftedAt: iso(row.draftedAt),
    expiresAt: iso(row.expiresAt),
    text: row.finalText ?? row.draftText ?? null,
    draftText: row.draftText ?? null,
    edited: row.reviewerAction === 'edited',
    codes: asCodes(row.checkCodes),
    textCodes,
    redFlag: row.redFlag,
    readingGrade: row.readingGrade ?? null,
    items,
    reviewerAction: row.reviewerAction ?? null,
    reviewerReason: row.reviewerReason ?? null,
    reviewerNote: row.reviewerNote ?? null,
    reviewedAt: iso(row.reviewedAt),
    sentAt: iso(row.sentAt),
    deliveryStatus: row.deliveryStatus ?? null,
    skipReason: row.skipReason ?? null,
    failCode: row.failCode ?? null,
    wordingReviewed: PATIENT_SUMMARY_COPY.reviewedBy !== null,
  };
}
