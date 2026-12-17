/** Enrollment scan: notices, left-out counts and field sources into a ScanResult (PLAN section 3.10). Owner: Agent B. Pure. */
import { mixedPaperPages } from './identity';
import type {
  DischargeAutofillSuggestions,
  DischargePatientMatch,
  ScanDemographics,
  ScanHints,
  ScanIdentity,
  ScanNotice,
  ScanResult,
  ScanSourceKey,
} from './types';
import type { VerifyResult } from './verify';

function sortedUnique(pages: readonly number[]): number[] {
  return [...new Set(pages.filter((p) => Number.isInteger(p) && p > 0))].sort((a, b) => a - b);
}

export function buildScanResult(input: {
  now: Date;
  pageCount: number;
  usedPages: number[];
  retakePages: number[];            // usable pages whose quality is 'retake'
  skippedPages: number[];           // active pages that were not usable
  truncated: boolean;
  language: 'en' | 'es' | 'other';
  verify: VerifyResult;
  suggestions: DischargeAutofillSuggestions;
  matches: DischargePatientMatch[];
  extractionWarnings: string[];
  llmAvailable: boolean;
  unparseableMedications: string[];
  demographics: ScanDemographics;
  demographicsPages: Partial<Record<'dob' | 'sex' | 'admissionDate', number>>;
  demographicsNotices: ScanNotice[];
  identity: ScanIdentity;
  hints: ScanHints;
}): ScanResult {
  // Sources: the page check's, plus the pages the demographics came from.
  const merged = new Map<ScanSourceKey, number[]>();
  for (const [key, pages] of Object.entries(input.verify.sources) as Array<[ScanSourceKey, number[] | undefined]>) {
    if (pages && pages.length > 0) merged.set(key, [...pages]);
  }
  for (const [key, page] of Object.entries(input.demographicsPages) as Array<['dob' | 'sex' | 'admissionDate', number | undefined]>) {
    if (typeof page !== 'number') continue;
    merged.set(key, [...(merged.get(key) ?? []), page]);
  }
  const sources: Partial<Record<ScanSourceKey, number[]>> = {};
  for (const [key, pages] of merged) {
    const list = sortedUnique(pages);
    if (list.length > 0) sources[key] = list;
  }

  // Notices, in the fixed order.
  const notices: ScanNotice[] = [];
  if (input.identity.mixedPapers) notices.push({ code: 'mixed_papers', pages: mixedPaperPages(input.identity.pages) });
  if (input.identity.typedName === 'mismatch') notices.push({ code: 'typed_name_mismatch' });
  if (input.truncated) notices.push({ code: 'truncated' });
  if (input.verify.suspiciousLines > 0) notices.push({ code: 'suspicious_lines', count: input.verify.suspiciousLines });
  const retake = sortedUnique(input.retakePages);
  if (retake.length > 0) notices.push({ code: 'retake_pages_used', pages: retake });
  const skipped = sortedUnique(input.skippedPages);
  if (skipped.length > 0) notices.push({ code: 'pages_skipped', pages: skipped });
  if (!input.llmAvailable) notices.push({ code: 'llm_unavailable' });
  for (const n of input.demographicsNotices) notices.push({ ...n });

  return {
    version: 1,
    builtAt: input.now.toISOString(),
    pageCount: input.pageCount,
    usedPages: sortedUnique(input.usedPages),
    truncated: input.truncated,
    language: input.language,
    suggestions: input.suggestions,
    matches: input.matches,
    extractionWarnings: [...input.extractionWarnings],
    unparseableMedications: [...input.unparseableMedications],
    demographics: input.demographics,
    sources,
    leftOut: input.verify.leftOut.map((l) => ({ ...l })),
    identity: input.identity,
    hints: input.hints,
    notices,
  };
}
