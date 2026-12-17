/**
 * Enrollment scan: the browser model (PLAN section 3.15). A pure reducer plus
 * selectors for the page tray. Object URLs, timers and requests live in the
 * hook (`useEnrollmentScan.ts`); this file never creates or revokes anything.
 *
 * Imports types only (plus the copy table, which itself imports types only),
 * so it runs in Node tests.
 */
import type {
  PageStatus,
  ScanPageView,
  ScanResult,
  ScanStatus,
  ScanView,
} from '../../api/enrollment-scans';
import { ENROLLMENT_SCAN_COPY, localErrorChip, pageErrorChip, retakeChip } from './copy';
import type { ChipTone, LocalPageError, TrayPage, TrayStage, UseEnrollmentScan } from './types';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** A tray page plus the bookkeeping the model needs. */
export interface ModelPage extends TrayPage {
  /** Insertion order; breaks ties in the display order. */
  seq: number;
  /** The server page this upload replaces (a retake or a Try again), if any. */
  replacesPageId: string | null;
}

export type ReadError = 'failed' | 'no_readable_pages' | 'expired';

export interface ScanUiState {
  scanId: string | null;
  scanStatus: ScanStatus | null;
  /** Active pages, in display order. */
  pages: ModelPage[];
  nextSeq: number;
  /** Client page ids the nurse removed or replaced; a later server view never brings them back. */
  dismissed: string[];
  starting: boolean;
  extracting: boolean;
  attaching: boolean;
  result: ScanResult | null;
  /** +1 for every new extraction result; survives `reset` so the page merges each result once. */
  resultVersion: number;
  readError: ReadError | null;
  restoreOffer: { pageCount: number } | null;
  /** The scan the restore offer is about (applied on `restore_accepted` when no fresher view is given). */
  restoreView: ScanView | null;
  retakeTarget: string | null;
  /** Armed by Done in the camera: read once every page is back and good. */
  autoRead: boolean;
  /**
   * A page the nurse removed is still active on the server (its delete failed).
   * Read stays off until it is gone, so a removed page never reaches the result.
   */
  cleanupFailed: boolean;
  /** The name typed on the form that was sent with the read in flight ("First Last"), if any. */
  readingTyped: string | null;
  /** The name typed on the form that was sent with the read behind the current result, if any. */
  typedAtRead: string | null;
}

export const initialScanState: ScanUiState = {
  scanId: null,
  scanStatus: null,
  pages: [],
  nextSeq: 1,
  dismissed: [],
  starting: false,
  extracting: false,
  attaching: false,
  result: null,
  resultVersion: 0,
  readError: null,
  restoreOffer: null,
  restoreView: null,
  retakeTarget: null,
  autoRead: false,
  cleanupFailed: false,
  readingTyped: null,
  typedAtRead: null,
};

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export type ScanAction =
  /** A new page. `prepared` false: still being normalized (stage `preparing`); true: ready to upload (`queued`).
   *  `replacesLocalId`: a retake; the new page takes that page's place. */
  | {
      type: 'add_local';
      localId: string;
      clientPageId: string;
      prepared: boolean;
      thumbUrl?: string | null;
      fullUrl?: string | null;
      replacesLocalId?: string | null;
      error?: LocalPageError | null;
    }
  /** Normalization finished for a `preparing` page. */
  | { type: 'prepared'; localId: string; thumbUrl: string | null; fullUrl: string | null }
  | { type: 'prepare_failed'; localId: string; error: LocalPageError }
  | { type: 'create_started' }
  | { type: 'create_failed'; error?: LocalPageError }
  | { type: 'scan_created'; view: ScanView }
  | { type: 'upload_started'; localId: string }
  | { type: 'upload_succeeded'; localId: string; page: ScanPageView; scan: ScanView }
  | { type: 'upload_failed'; localId: string; error: LocalPageError }
  /** Try again on a failed page: queue the same photo again under `clientPageId`. */
  | { type: 'retry_page'; localId: string; clientPageId: string }
  | { type: 'scan_view'; view: ScanView }
  | { type: 'remove_local'; localId: string }
  /** `typedName`: the name typed on the form sent with this read ("First Last"), if any. */
  | { type: 'extract_started'; typedName?: string | null }
  | { type: 'extract_succeeded'; view: ScanView }
  | { type: 'extract_failed'; error: ReadError }
  | { type: 'attach_started' }
  | { type: 'attach_finished' }
  | { type: 'restore_offer'; view: ScanView }
  | { type: 'restore_accepted'; view?: ScanView }
  | { type: 'restore_declined' }
  | { type: 'retake_target'; localId: string | null }
  | { type: 'arm_auto_read' }
  | { type: 'disarm_auto_read' }
  /** Deleting a removed page on the server failed; Read waits until a later try works. */
  | { type: 'cleanup_failed' }
  /** No removed page is left on the server. */
  | { type: 'cleanup_done' }
  /**
   * The server said the scan expired (410). Forget it and start a fresh one:
   * `keep` lists the pages that still have their photo (or are still being
   * prepared), each under a new client page id; every other page is dropped.
   */
  | { type: 'scan_expired'; keep: Array<{ localId: string; clientPageId: string }>; armAutoRead?: boolean }
  | { type: 'reset' };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BUSY_STAGES: readonly TrayStage[] = ['preparing', 'queued', 'uploading', 'reading'];

function stageForStatus(status: PageStatus): TrayStage {
  if (status === 'reading') return 'reading';
  if (status === 'read') return 'done';
  return 'failed';
}

/** Sorts by display number then insertion order, then renumbers 1..N with no gaps. */
function ordered(pages: ModelPage[]): ModelPage[] {
  const sorted = [...pages].sort((a, b) => a.number - b.number || a.seq - b.seq);
  return sorted.map((page, i) => (page.number === i + 1 ? page : { ...page, number: i + 1 }));
}

function nextNumber(pages: readonly ModelPage[]): number {
  return pages.reduce((max, p) => Math.max(max, p.number), 0) + 1;
}

function viewPage(view: ScanPageView, seq: number): ModelPage {
  return {
    localId: `srv:${view.id}`,
    clientPageId: view.clientPageId,
    number: view.number,
    thumbUrl: null,
    fullUrl: null,
    stage: stageForStatus(view.status),
    view,
    localError: null,
    attempts: 0,
    seq,
    replacesPageId: null,
  };
}

/** Applies one server page view to a local page. An in-flight upload keeps its stage until its own answer. */
function applyView(page: ModelPage, view: ScanPageView): ModelPage {
  if (page.stage === 'uploading') return { ...page, view, number: view.number };
  return { ...page, view, number: view.number, stage: stageForStatus(view.status), localError: null, replacesPageId: null };
}

/**
 * Merges a server scan view into the local pages by `clientPageId`.
 * - A local page the server lists gets its view, number and stage.
 * - A local page the server knew (it has a view) but no longer lists, and
 *   that is not being re-sent, was removed on the server and is dropped.
 * - A server page with no local page is added without a photo, unless the
 *   nurse removed it, or a local page is replacing it.
 */
function mergeView(state: ScanUiState, view: ScanView): ScanUiState {
  const byClient = new Map(view.pages.filter((p) => p.status !== 'removed').map((p) => [p.clientPageId, p]));
  const activeIds = new Set(view.pages.filter((p) => p.status !== 'removed').map((p) => p.id));
  const replacing = new Set(state.pages.map((p) => p.replacesPageId).filter((id): id is string => Boolean(id)));
  const dismissed = new Set(state.dismissed);
  const seen = new Set<string>();
  let nextSeq = state.nextSeq;

  const pages: ModelPage[] = [];
  for (const page of state.pages) {
    const serverPage = byClient.get(page.clientPageId);
    if (serverPage) {
      seen.add(page.clientPageId);
      pages.push(applyView(page, serverPage));
      continue;
    }
    const onItsWay = page.stage === 'preparing' || page.stage === 'queued' || page.stage === 'uploading';
    if (page.view && !onItsWay) {
      // The server knew this page and no longer lists it: removed elsewhere.
      continue;
    }
    // The server page this one was going to replace is gone (removed or deleted):
    // send it as a new page, since the server refuses to replace a removed page.
    if (page.replacesPageId && page.stage !== 'uploading' && !activeIds.has(page.replacesPageId)) {
      pages.push({ ...page, replacesPageId: null });
      continue;
    }
    pages.push(page);
  }
  for (const serverPage of view.pages) {
    if (serverPage.status === 'removed' || seen.has(serverPage.clientPageId)) continue;
    if (dismissed.has(serverPage.clientPageId) || replacing.has(serverPage.id)) continue;
    pages.push(viewPage(serverPage, nextSeq));
    nextSeq += 1;
  }

  const next: ScanUiState = {
    ...state,
    scanId: view.id,
    scanStatus: view.status,
    pages: ordered(pages),
    nextSeq,
  };
  if (view.status === 'open') {
    next.result = null;
  }
  return next;
}

/** After any page change: a flagged or failed page disarms the auto-read. */
function settle(state: ScanUiState): ScanUiState {
  if (state.autoRead && state.pages.some((p) => p.stage === 'failed' || isFlaggedPage(p))) {
    return { ...state, autoRead: false };
  }
  return state;
}

function updatePage(state: ScanUiState, localId: string, change: (page: ModelPage) => ModelPage): ScanUiState {
  let found = false;
  const pages = state.pages.map((page) => {
    if (page.localId !== localId) return page;
    found = true;
    return change(page);
  });
  return found ? { ...state, pages } : state;
}

/** A page change (add, retake, remove): the old result no longer matches the pages. */
function pagesChanged(state: ScanUiState): ScanUiState {
  return { ...state, result: null, readError: null, autoRead: false, typedAtRead: null };
}

/**
 * The "photos expired" message goes once every page re-sent after the expiry
 * is back on the server (nothing is still being prepared or sent).
 */
function clearExpiredWhenBack(state: ScanUiState): ScanUiState {
  if (state.readError !== 'expired' || state.pages.length === 0) return state;
  const sending = state.pages.some((p) => p.stage === 'preparing' || p.stage === 'queued' || p.stage === 'uploading');
  return sending ? state : { ...state, readError: null };
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

export function scanReducer(state: ScanUiState, action: ScanAction): ScanUiState {
  switch (action.type) {
    case 'add_local': {
      if (state.pages.some((p) => p.localId === action.localId)) return state;
      const replaced = action.replacesLocalId
        ? state.pages.find((p) => p.localId === action.replacesLocalId) ?? null
        : null;
      const rest = replaced ? state.pages.filter((p) => p.localId !== replaced.localId) : state.pages;
      const page: ModelPage = {
        localId: action.localId,
        clientPageId: action.clientPageId,
        number: replaced ? replaced.number : nextNumber(state.pages),
        thumbUrl: action.thumbUrl ?? null,
        fullUrl: action.fullUrl ?? null,
        stage: action.error ? 'failed' : action.prepared ? 'queued' : 'preparing',
        view: null,
        localError: action.error ?? null,
        attempts: 0,
        seq: replaced ? replaced.seq : state.nextSeq,
        // A page the server never saw is simply dropped; one it has is replaced on upload.
        replacesPageId: replaced ? replaced.view?.id ?? replaced.replacesPageId : null,
      };
      const dismissed = replaced ? [...state.dismissed, replaced.clientPageId] : state.dismissed;
      return pagesChanged({
        ...state,
        pages: ordered([...rest, page]),
        nextSeq: state.nextSeq + 1,
        dismissed,
        // A photo for a retake consumes the target; a target whose page is gone is dropped too.
        retakeTarget:
          action.replacesLocalId || !rest.some((p) => p.localId === state.retakeTarget) ? null : state.retakeTarget,
        // Taking new photos instead of answering the restore offer drops the offer.
        restoreOffer: null,
        restoreView: null,
      });
    }
    case 'prepared':
      return updatePage(state, action.localId, (page) =>
        page.stage === 'preparing'
          ? { ...page, thumbUrl: action.thumbUrl, fullUrl: action.fullUrl, stage: 'queued' }
          : page
      );
    case 'prepare_failed':
      return settle(updatePage(state, action.localId, (page) => ({ ...page, stage: 'failed', localError: action.error })));
    case 'create_started':
      return { ...state, starting: true };
    case 'create_failed': {
      const error = action.error ?? 'create_failed';
      const pages = state.pages.map((page) =>
        page.stage === 'queued' ? { ...page, stage: 'failed' as const, localError: error } : page
      );
      return settle({ ...state, starting: false, pages });
    }
    case 'scan_created':
      return { ...mergeView({ ...state, starting: false }, action.view) };
    case 'upload_started':
      return updatePage(state, action.localId, (page) => ({
        ...page,
        stage: 'uploading',
        localError: null,
        attempts: page.attempts + 1,
      }));
    case 'upload_succeeded': {
      const withPage = updatePage(state, action.localId, (page) => ({
        ...page,
        clientPageId: action.page.clientPageId,
        view: action.page,
        number: action.page.number,
        stage: stageForStatus(action.page.status),
        localError: null,
        replacesPageId: null,
      }));
      return clearExpiredWhenBack(settle(mergeView(withPage, action.scan)));
    }
    case 'upload_failed':
      return settle(updatePage(state, action.localId, (page) => ({ ...page, stage: 'failed', localError: action.error })));
    case 'retry_page': {
      const page = state.pages.find((p) => p.localId === action.localId);
      if (!page || page.stage !== 'failed') return state;
      const replacesPageId = page.view ? page.view.id : page.replacesPageId;
      const dismissed =
        page.clientPageId !== action.clientPageId ? [...state.dismissed, page.clientPageId] : state.dismissed;
      return pagesChanged({
        ...updatePage(state, action.localId, (p) => ({
          ...p,
          clientPageId: action.clientPageId,
          stage: 'queued',
          localError: null,
          attempts: 0,
          view: null,
          replacesPageId,
        })),
        dismissed,
      });
    }
    case 'scan_view':
      return settle(mergeView(state, action.view));
    case 'remove_local': {
      const page = state.pages.find((p) => p.localId === action.localId);
      if (!page) return state;
      return pagesChanged({
        ...state,
        pages: ordered(state.pages.filter((p) => p.localId !== action.localId)),
        dismissed: [...state.dismissed, page.clientPageId],
        retakeTarget: state.retakeTarget === action.localId ? null : state.retakeTarget,
      });
    }
    case 'extract_started':
      return { ...state, extracting: true, readError: null, readingTyped: action.typedName || null };
    case 'extract_succeeded': {
      const merged = mergeView({ ...state, extracting: false }, action.view);
      if (!action.view.result) {
        return { ...merged, result: null, readError: 'failed', autoRead: false, typedAtRead: null };
      }
      return {
        ...merged,
        result: action.view.result,
        resultVersion: state.resultVersion + 1,
        readError: null,
        autoRead: false,
        typedAtRead: state.readingTyped,
      };
    }
    case 'extract_failed':
      return { ...state, extracting: false, readError: action.error, autoRead: false };
    case 'attach_started':
      return { ...state, attaching: true };
    case 'attach_finished':
      return { ...state, attaching: false };
    case 'restore_offer':
      return { ...state, restoreOffer: { pageCount: activeServerPages(action.view).length }, restoreView: action.view };
    case 'restore_accepted': {
      const view = action.view ?? state.restoreView;
      if (!view) return { ...state, restoreOffer: null, restoreView: null };
      const pages = activeServerPages(view).map((p, i) => viewPage(p, state.nextSeq + i));
      const result = view.status === 'extracted' || view.status === 'attaching' ? view.result : null;
      return {
        ...state,
        scanId: view.id,
        scanStatus: view.status,
        pages: ordered(pages),
        nextSeq: state.nextSeq + pages.length,
        restoreOffer: null,
        restoreView: null,
        result,
        resultVersion: result ? state.resultVersion + 1 : state.resultVersion,
        readError: null,
        // A restored result's read happened before the reload: the typed name sent then is unknown.
        typedAtRead: null,
      };
    }
    case 'restore_declined':
      return { ...initialScanState, resultVersion: state.resultVersion, nextSeq: state.nextSeq };
    case 'retake_target':
      // Cancelling with no target is a no-op, so it is safe to call at any time.
      if (action.localId === null && state.retakeTarget === null) return state;
      if (action.localId !== null && !state.pages.some((p) => p.localId === action.localId)) return state;
      return { ...state, retakeTarget: action.localId, autoRead: action.localId !== null ? false : state.autoRead };
    case 'arm_auto_read':
      return settle({ ...state, autoRead: true });
    case 'disarm_auto_read':
      return state.autoRead ? { ...state, autoRead: false } : state;
    case 'cleanup_failed':
      return {
        ...state,
        cleanupFailed: true,
        readError: state.extracting ? state.readError : 'failed',
        autoRead: false,
      };
    case 'cleanup_done':
      if (!state.cleanupFailed) return state;
      return { ...state, cleanupFailed: false, readError: state.readError === 'failed' ? null : state.readError };
    case 'scan_expired': {
      const keep = new Map(action.keep.map((k) => [k.localId, k.clientPageId]));
      const pages: ModelPage[] = [];
      for (const page of state.pages) {
        const clientPageId = keep.get(page.localId);
        if (clientPageId === undefined) continue;
        const permanent = page.localError !== null && PERMANENT_LOCAL.has(page.localError);
        pages.push({
          ...page,
          clientPageId,
          view: null,
          replacesPageId: null,
          attempts: 0,
          stage: page.stage === 'preparing' ? 'preparing' : permanent ? 'failed' : 'queued',
          localError: permanent ? page.localError : null,
        });
      }
      const dropped = state.pages.length - pages.length;
      // "These photos expired" only for pages the server had (they had a view) and that cannot be re-sent.
      const droppedFromServer = state.pages.some((p) => !keep.has(p.localId) && p.view !== null);
      return settle({
        ...initialScanState,
        resultVersion: state.resultVersion,
        nextSeq: state.nextSeq,
        pages: ordered(pages),
        retakeTarget: pages.some((p) => p.localId === state.retakeTarget) ? state.retakeTarget : null,
        // Photos the browser no longer has must be taken again; the tray says so.
        readError: droppedFromServer ? 'expired' : null,
        autoRead: dropped === 0 && pages.length > 0 && (Boolean(action.armAutoRead) || state.autoRead),
      });
    }
    case 'reset':
      return { ...initialScanState, resultVersion: state.resultVersion, nextSeq: state.nextSeq };
    default:
      return state;
  }
}

function activeServerPages(view: ScanView): ScanPageView[] {
  return view.pages.filter((p) => p.status !== 'removed');
}

/** Local errors a re-send cannot fix (an expired scan keeps these pages as they are). */
const PERMANENT_LOCAL: ReadonlySet<LocalPageError> = new Set<LocalPageError>([
  'too_large', 'unsupported_type', 'page_limit', 'upload_limit', 'heic_unsupported', 'decode_failed',
]);

/**
 * Server pages that are still active but that the tray no longer holds: the
 * nurse removed them (their client page id is dismissed) or retook them and
 * the replacement failed. They must be deleted on the server before a read,
 * or extraction would use them. A page an upload in flight is replacing is
 * left alone (that upload removes it).
 */
export function orphanServerPageIds(state: ScanUiState, view: ScanView): string[] {
  const held = new Set(state.pages.map((p) => p.clientPageId));
  const dismissed = new Set(state.dismissed);
  const inFlight = new Set<string>();
  const failedReplacing = new Set<string>();
  for (const page of state.pages) {
    if (!page.replacesPageId) continue;
    if (page.stage === 'failed') failedReplacing.add(page.replacesPageId);
    else inFlight.add(page.replacesPageId);
  }
  return activeServerPages(view)
    .filter((p) => !held.has(p.clientPageId))
    .filter((p) => dismissed.has(p.clientPageId) || failedReplacing.has(p.id))
    .filter((p) => !inFlight.has(p.id))
    .map((p) => p.id);
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

/** Active pages in display order. */
export function activePages(state: ScanUiState): ModelPage[] {
  return state.pages;
}

/** A page the server read but flagged: quality other than good. */
export function isFlaggedPage(page: TrayPage): boolean {
  if (page.stage !== 'done' || !page.view) return false;
  const quality = page.view.quality;
  return quality === 'retake' || quality === 'not_paperwork' || quality === 'unreadable';
}

export function flaggedPages(state: ScanUiState): ModelPage[] {
  return state.pages.filter(isFlaggedPage);
}

function anyBusyPage(state: ScanUiState): boolean {
  return state.pages.some((p) => BUSY_STAGES.includes(p.stage));
}

/** Every page is back, read and good (and there is at least one). */
export function allPagesGood(state: ScanUiState): boolean {
  return (
    state.pages.length > 0 &&
    state.pages.every((p) => p.stage === 'done' && p.view !== null && p.view.quality === 'good')
  );
}

/**
 * Read pages is allowed: a scan exists, no page is still on its way, at least
 * one page was read as good or usable (`retake`), nothing else is running, and
 * there is no current result.
 */
export function canRead(state: ScanUiState): boolean {
  if (!state.scanId || state.extracting || state.attaching || state.starting) return false;
  if (state.result || state.cleanupFailed) return false;
  if (state.pages.length === 0 || anyBusyPage(state)) return false;
  return state.pages.some(
    (p) => p.stage === 'done' && p.view !== null && (p.view.quality === 'good' || p.view.quality === 'retake')
  );
}

export function busyOf(state: ScanUiState): UseEnrollmentScan['busy'] {
  if (state.attaching) return 'attaching';
  if (state.extracting) return 'extracting';
  if (state.starting) return 'starting';
  if (state.pages.some((p) => p.stage === 'preparing' || p.stage === 'queued' || p.stage === 'uploading')) {
    return 'uploading';
  }
  if (state.pages.some((p) => p.stage === 'reading')) return 'reading';
  return 'idle';
}

/**
 * The queued pages to start now, in display order, so that at most
 * `concurrency` uploads run at once. Nothing uploads before the scan exists.
 */
export function nextToUpload(state: ScanUiState, concurrency: number): ModelPage[] {
  if (!state.scanId) return [];
  const running = state.pages.filter((p) => p.stage === 'uploading').length;
  const room = Math.max(0, concurrency - running);
  if (room === 0) return [];
  return state.pages.filter((p) => p.stage === 'queued').slice(0, room);
}

/** Why Proceed cannot open the form while pages wait for a read (the same words the tray uses). */
export type ProceedReadBlock = 'read_first' | 'read_failed' | 'no_readable_pages' | 'expired';

/**
 * The message Proceed shows when there are pages but no result. A failed read,
 * a removed page that could not be cleared off the server, or a scan that could
 * not be started all say tray.readFailed; tray.noReadablePages only when no page
 * can be read; tray.expired only for the expiry message.
 */
export function proceedReadBlock(scan: Pick<UseEnrollmentScan, 'readError' | 'canRead' | 'pages'>): ProceedReadBlock {
  if (scan.readError === 'expired') return 'expired';
  if (scan.readError === 'failed') return 'read_failed';
  if (scan.readError === 'no_readable_pages') return 'no_readable_pages';
  if (scan.pages.some((p) => p.localError === 'create_failed')) return 'read_failed';
  if (!scan.canRead) return 'no_readable_pages';
  return 'read_first';
}

/** Armed, nothing still on its way or running, no result yet, and every page good. */
export function shouldAutoRead(state: ScanUiState): boolean {
  if (!state.autoRead || state.extracting || state.attaching || state.starting || state.result) return false;
  if (!state.scanId || anyBusyPage(state)) return false;
  return allPagesGood(state);
}

// ---------------------------------------------------------------------------
// Chips (tray, camera strip, page viewer)
// ---------------------------------------------------------------------------

export interface PageChip {
  text: string;
  tone: ChipTone;
}

/** The status chip for a page (PLAN section 3.16, chip rules). */
export function trayChip(page: TrayPage): PageChip {
  const chip = ENROLLMENT_SCAN_COPY.chip;
  if (page.localError) return { text: localErrorChip(page.localError), tone: 'bad' };
  if (page.stage === 'preparing' || page.stage === 'queued') return { text: chip.waiting, tone: 'busy' };
  if (page.stage === 'uploading' || page.stage === 'reading') return { text: chip.reading, tone: 'busy' };
  const view = page.view;
  if (view?.errorCode) return { text: pageErrorChip(view.errorCode), tone: 'bad' };
  if (page.stage === 'failed' || !view) return { text: chip.network, tone: 'bad' };
  switch (view.quality) {
    case 'retake':
      return { text: retakeChip(view.issues), tone: 'watch' };
    case 'not_paperwork':
      return { text: chip.not_paperwork, tone: 'bad' };
    case 'unreadable':
      return { text: chip.unreadable, tone: 'bad' };
    default:
      return view.issues.includes('handwriting')
        ? { text: chip.handwriting, tone: 'watch' }
        : { text: chip.read, tone: 'good' };
  }
}

const RETRYABLE_LOCAL: ReadonlySet<LocalPageError> = new Set<LocalPageError>([
  'network', 'create_failed', 'interrupted', 'busy', 'rate_limited',
]);
const RETRYABLE_SERVER: ReadonlySet<string> = new Set(['model_error', 'model_timeout', 'interrupted']);

/** Try again shows for a page that failed for a network, model or interrupted reason and still has its photo. */
export function canRetryPage(page: TrayPage): boolean {
  if (page.stage !== 'failed' || !page.fullUrl) return false;
  if (page.localError) return RETRYABLE_LOCAL.has(page.localError);
  return Boolean(page.view?.errorCode && RETRYABLE_SERVER.has(page.view.errorCode));
}

/** Chip colors from the brand (pills only, never a colored left stroke). */
export const CHIP_TONE_STYLE: Record<ChipTone, { color: string; background: string }> = {
  good: { color: '#4E8C73', background: '#E5F0EA' },
  watch: { color: '#B57A43', background: '#F8EADB' },
  bad: { color: '#D2553F', background: '#FBE7E0' },
  busy: { color: '#4E7BA6', background: '#EAF6FF' },
};

// ---------------------------------------------------------------------------
// Tray page card pill (paper facts PLAN 3.12.1)
// ---------------------------------------------------------------------------

/** The page card's compact status pill, plus the chip text as a detail line when the page needs a look. */
export interface TrayPill {
  label: string;
  tone: ChipTone;
  /** The full chip message, shown under the pill; null for a good or busy page. */
  detail: string | null;
}

/**
 * The tray card's pill, built from `trayChip` (which stays as it is: the camera
 * strip and the page viewer read it). Good says "Readable"; busy keeps the chip's
 * own "Waiting…" or "Reading…"; watch and bad say "Check this page" and
 * "Not read" and carry the chip message as the detail.
 */
export function trayPill(page: TrayPage): TrayPill {
  const chip = trayChip(page);
  const pill = ENROLLMENT_SCAN_COPY.pill;
  switch (chip.tone) {
    case 'good':
      return { label: pill.readable, tone: 'good', detail: null };
    case 'busy':
      return { label: chip.text, tone: 'busy', detail: null };
    case 'watch':
      return { label: pill.check, tone: 'watch', detail: chip.text };
    case 'bad':
      return { label: pill.notRead, tone: 'bad', detail: chip.text };
  }
}

/**
 * Pill text colors: the darker shades of each tone, every one at least 4.5:1 on
 * its CHIP_TONE_STYLE fill (the test computes the ratios). The fills and the
 * icon colors stay CHIP_TONE_STYLE's.
 */
export const PILL_TEXT_COLOR: Record<ChipTone, string> = {
  good: '#3d7560',
  watch: '#8a5a2c',
  bad: '#8c3829',
  busy: '#33526f',
};
