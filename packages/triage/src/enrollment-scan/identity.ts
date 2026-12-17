/**
 * Enrollment scan: names and MRNs per page, mixed papers, typed-name check
 * (PLAN section 3.9). Owner: Agent B. Pure: no I/O, no clock, no env reads.
 *
 * Reuses the identity check's own rules (identityOnPage and
 * checkPaperworkIdentity from discharge-photos/facts.ts, nickname groups
 * included). Names and MRNs are PHI: never logged.
 */
import { checkPaperworkIdentity, identityOnPage } from '../discharge-photos/facts';
import type { ScanIdentity, ScanIdentityPage } from './types';

/** "Last, First" gives first and last; otherwise the first word is the first name and the rest the last name. */
export function splitNameOnPaper(name: string): { firstName: string | null; lastName: string | null } {
  const trimmed = (name ?? '').trim();
  if (trimmed.length === 0) return { firstName: null, lastName: null };
  const comma = trimmed.indexOf(',');
  if (comma > 0) {
    const last = trimmed.slice(0, comma).trim();
    const first = trimmed.slice(comma + 1).trim();
    return { firstName: first || null, lastName: last || null };
  }
  const words = trimmed.split(/\s+/);
  return { firstName: words[0] ?? null, lastName: words.slice(1).join(' ') || null };
}

/** MRNs compared as letters and digits, lowercase, leading zeros dropped (PLAN section 3.7). */
export function normalizeScanMrn(raw: string | null | undefined): string {
  return (raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+/, '');
}

function namesDisagree(firstName: string, laterName: string): boolean {
  return (
    checkPaperworkIdentity({
      nameOnPaper: laterName,
      mrnOnPaper: null,
      patient: splitNameOnPaper(firstName),
      chartMrn: null,
    }).result === 'mismatch'
  );
}

/**
 * The pages that show the papers come from more than one patient: the first
 * page with a name or MRN, plus every later page whose name does not match the
 * first name or whose MRN differs from the first MRN. Empty when they agree.
 */
export function mixedPaperPages(pages: readonly ScanIdentityPage[]): number[] {
  const firstName = pages.find((p) => p.name)?.name ?? null;
  const firstNamePage = pages.find((p) => p.name)?.page ?? null;
  const firstMrnPage = pages.find((p) => normalizeScanMrn(p.mrn).length > 0) ?? null;
  const firstMrn = firstMrnPage ? normalizeScanMrn(firstMrnPage.mrn) : '';
  const disagree = new Set<number>();
  for (const p of pages) {
    if (firstName && p.name && p.page !== firstNamePage && namesDisagree(firstName, p.name)) {
      disagree.add(p.page);
      if (firstNamePage !== null) disagree.add(firstNamePage);
    }
    const mrn = normalizeScanMrn(p.mrn);
    if (firstMrn && mrn && mrn !== firstMrn) {
      disagree.add(p.page);
      if (firstMrnPage) disagree.add(firstMrnPage.page);
    }
  }
  return [...disagree].sort((a, b) => a - b);
}

export function checkScanIdentity(
  pageTexts: string[],
  typed?: { firstName?: string; lastName?: string }
): ScanIdentity {
  const pages: ScanIdentityPage[] = [];
  (pageTexts ?? []).forEach((text, idx) => {
    const { name, mrn } = identityOnPage(typeof text === 'string' ? text : '');
    if (name || mrn) pages.push({ page: idx + 1, name, mrn });
  });
  const nameOnPapers = pages.find((p) => p.name)?.name ?? null;
  const mixedPapers = mixedPaperPages(pages).length > 0;

  const typedFirst = typeof typed?.firstName === 'string' ? typed.firstName.trim() : '';
  const typedLast = typeof typed?.lastName === 'string' ? typed.lastName.trim() : '';
  const typedName =
    typedFirst.length === 0
      ? null
      : checkPaperworkIdentity({
          nameOnPaper: nameOnPapers,
          mrnOnPaper: null,
          patient: { firstName: typedFirst, lastName: typedLast || null },
          chartMrn: null,
        }).result;

  return { mixedPapers, pages, nameOnPapers, typedName };
}
