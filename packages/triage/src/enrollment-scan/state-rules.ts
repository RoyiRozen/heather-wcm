/**
 * Enrollment scan state rules (PLAN section 3.4, first half). Pure: the edge
 * matrices, page quality, usable pages, display order and the extract gate.
 * state.ts (the one writer) and the views build on these.
 *
 * Row statuses are plain strings in drizzle, so the helpers accept any string
 * and treat an unknown status as having no edges.
 */
import type {
  EnrollmentScanPageRow,
  EnrollmentScanRow,
  PageIssue,
  PageQuality,
  PageStatus,
  ScanStatus,
} from './types';

export const SCAN_EDGES: Record<ScanStatus, readonly ScanStatus[]> = {
  open:       ['open', 'extracting', 'discarded', 'expired'],
  extracting: ['extracted', 'failed', 'expired'],
  extracted:  ['open', 'extracting', 'attaching', 'discarded', 'expired'],
  failed:     ['open', 'extracting', 'discarded', 'expired'],
  attaching:  ['attached', 'extracted'],
  attached:   [],
  discarded:  [],
  expired:    [],
};
export const PAGE_EDGES: Record<PageStatus, readonly PageStatus[]> = {
  reading: ['read', 'failed', 'removed'],
  read:    ['removed'],
  failed:  ['removed'],
  removed: [],
};
export const ACCEPTS_PAGES: readonly ScanStatus[] = ['open', 'extracted', 'failed'];
export const CAN_EXTRACT_FROM: readonly ScanStatus[] = ['open', 'extracted', 'failed'];
export const OPEN_FOR_EXPIRY: readonly ScanStatus[] = ['open', 'extracting', 'extracted', 'failed'];
export const CLOSED: readonly ScanStatus[] = ['attached', 'discarded', 'expired'];

/** Issues that make a read page a retake (rotated and handwriting alone do not). */
const RETAKE_ISSUES: readonly PageIssue[] = ['blurry', 'cut_off', 'glare', 'too_dark', 'too_far'];

export type PageQualityInput = Pick<EnrollmentScanPageRow, 'status' | 'isPaperwork' | 'legibility' | 'issues' | 'text'>;
export type UsablePageInput = Pick<EnrollmentScanPageRow, 'status' | 'isPaperwork' | 'legibility' | 'text'>;
export type OrderedPageInput = Pick<EnrollmentScanPageRow, 'status' | 'position' | 'createdAt' | 'id'>;
export type ExtractScanInput = Pick<EnrollmentScanRow, 'status'>;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function canTransitionScan(from: string, to: string): boolean {
  if (!hasOwn(SCAN_EDGES, from)) return false;
  return (SCAN_EDGES[from as ScanStatus] as readonly string[]).includes(to);
}

export function canTransitionPage(from: string, to: string): boolean {
  if (!hasOwn(PAGE_EDGES, from)) return false;
  return (PAGE_EDGES[from as PageStatus] as readonly string[]).includes(to);
}

function hasText(text: string | null | undefined): boolean {
  return (text ?? '').trim().length > 0;
}

/**
 * null unless the page is read. Then, in this order: not paperwork, unreadable
 * (legibility or empty text), retake (partly readable or a retake issue), good.
 */
export function pageQuality(page: PageQualityInput): PageQuality | null {
  if (page.status !== 'read') return null;
  if (page.isPaperwork === false) return 'not_paperwork';
  if (page.legibility === 'unreadable' || !hasText(page.text)) return 'unreadable';
  const issues = page.issues ?? [];
  if (page.legibility === 'partly_readable' || issues.some((i) => RETAKE_ISSUES.includes(i))) return 'retake';
  return 'good';
}

/** Read, paperwork (or unknown), text not empty, not unreadable. Retake pages are usable. */
export function isUsablePage(page: UsablePageInput): boolean {
  return (
    page.status === 'read' &&
    page.isPaperwork !== false &&
    hasText(page.text) &&
    page.legibility !== 'unreadable'
  );
}

/** Pages that are not removed, by position, then createdAt, then id. Display number = index + 1. */
export function activePagesInOrder<T extends OrderedPageInput>(pages: readonly T[]): T[] {
  return pages
    .filter((p) => p.status !== 'removed')
    .sort((a, b) => {
      if (a.position !== b.position) return a.position - b.position;
      const ta = a.createdAt.getTime();
      const tb = b.createdAt.getTime();
      if (ta !== tb) return ta - tb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/** Status in CAN_EXTRACT_FROM, no active page still reading, at least one usable page. */
export function canExtract(scan: ExtractScanInput, pages: readonly UsablePageInput[]): boolean {
  if (!(CAN_EXTRACT_FROM as readonly string[]).includes(scan.status)) return false;
  const active = pages.filter((p) => p.status !== 'removed');
  if (active.some((p) => p.status === 'reading')) return false;
  return active.some(isUsablePage);
}
