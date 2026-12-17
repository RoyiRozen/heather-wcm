/**
 * SDOH code bank — pure view layer (FEATURE_SDOH_CODE_CAPTURE).
 *
 * Documentation is rendered on read, so an accepted row's copy-paste text
 * always names its reviewer and a suggestion's text carries a blank reviewer
 * line. The CSV export is for the care team's own workflow (it contains patient
 * names and quotes — PHI — and is served only to authorized, org-scoped users).
 */
import {
  renderSdohDocumentation,
  renderSdohDocumentationBundle,
  type SdohCheckResult,
  type SdohDocumentationInput,
} from '../../../../packages/triage/src/sdoh-code-capture';
import type { SdohEvidenceItem } from '../../../../packages/storage/src/repositories/sdoh-code-repository';
import type { SdohCodeCapture } from '../../../../packages/storage/src/schema';

export type SdohCaptureView = {
  id: string;
  patientId: string;
  patientName: string;
  code: string;
  title: string;
  domain: string;
  summary: string;
  status: string;
  confidence: number;
  rationale: string | null;
  channel: string;
  dateOfService: string;
  lastSeen: string;
  mentions: number;
  evidence: SdohEvidenceItem[];
  checks: SdohCheckResult[];
  warnings: string[];
  pairingNote: string | null;
  codeSetRelease: string;
  catalogVersion: string;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  documentation: string;
};

function docInput(row: SdohCodeCapture): SdohDocumentationInput {
  const evidence = (row.evidence as SdohEvidenceItem[]) ?? [];
  // Most recent quotes first: the chart note documents what the patient says now.
  const quotes = [...evidence].reverse().map((e) => e.quote);
  const latest = evidence[evidence.length - 1];
  return {
    code: row.code,
    title: row.codeTitle,
    summary: row.summary,
    pairing: row.pairingNote,
    channel: latest?.channel ?? row.channel,
    dateOfService: latest?.dateOfService ?? row.dateOfService,
    quotes: [...new Set(quotes)],
    reviewer:
      row.status === 'accepted' && row.reviewedByName && row.reviewedAt
        ? { name: row.reviewedByName, at: new Date(row.reviewedAt).toISOString() }
        : null,
  };
}

export function buildSdohCaptureView(row: SdohCodeCapture, patientName: string): SdohCaptureView {
  const evidence = (row.evidence as SdohEvidenceItem[]) ?? [];
  const checks = (row.checks as SdohCheckResult[]) ?? [];
  const latest = evidence[evidence.length - 1];
  return {
    id: row.id,
    patientId: row.patientId,
    patientName,
    code: row.code,
    title: row.codeTitle,
    domain: row.domain,
    summary: row.summary,
    status: row.status,
    confidence: row.confidence,
    rationale: row.rationale,
    channel: row.channel,
    dateOfService: row.dateOfService,
    lastSeen: latest?.dateOfService ?? row.dateOfService,
    mentions: evidence.length,
    evidence,
    checks,
    // human_signoff_required is the workflow itself (the Accept button), not a warning.
    warnings: checks.filter((c) => c.outcome === 'warn' && c.id !== 'human_signoff_required').map((c) => c.detail),
    pairingNote: row.pairingNote,
    codeSetRelease: row.codeSetRelease,
    catalogVersion: row.catalogVersion,
    reviewedByName: row.reviewedByName,
    reviewedAt: row.reviewedAt ? new Date(row.reviewedAt).toISOString() : null,
    reviewNote: row.reviewNote,
    documentation: renderSdohDocumentation(docInput(row)),
  };
}

/** "Copy all accepted" for one patient. */
export function buildAcceptedBundle(rows: SdohCodeCapture[]): string {
  return renderSdohDocumentationBundle(
    rows.filter((r) => r.status === 'accepted').sort((a, b) => a.code.localeCompare(b.code)).map(docInput)
  );
}

export type SdohBoardSummary = {
  suggested: number;
  accepted: number;
  dismissed: number;
  patientsWithSuggestions: number;
  byDomain: Record<string, number>;
};

export function summarizeSdohBoard(views: SdohCaptureView[]): SdohBoardSummary {
  const byDomain: Record<string, number> = {};
  const patients = new Set<string>();
  let suggested = 0;
  let accepted = 0;
  let dismissed = 0;
  for (const v of views) {
    if (v.status === 'suggested') {
      suggested++;
      patients.add(v.patientId);
    }
    if (v.status === 'accepted') accepted++;
    if (v.status === 'dismissed') dismissed++;
    if (v.status === 'suggested' || v.status === 'accepted') byDomain[v.domain] = (byDomain[v.domain] ?? 0) + 1;
  }
  return { suggested, accepted, dismissed, patientsWithSuggestions: patients.size, byDomain };
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  // Neutralise spreadsheet formula injection and quote everything.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function sdohBoardCsv(views: SdohCaptureView[]): string {
  const header = ['patient', 'code', 'title', 'status', 'date_of_service', 'last_seen', 'mentions', 'reviewed_by', 'reviewed_at', 'documentation'];
  const lines = views.map((v) =>
    [v.patientName, v.code, v.title, v.status, v.dateOfService, v.lastSeen, v.mentions, v.reviewedByName, v.reviewedAt, v.documentation]
      .map(csvCell)
      .join(',')
  );
  return [header.join(','), ...lines].join('\n') + '\n';
}
