/**
 * Enrollment scan: the browser hook (PLAN section 3.15).
 *
 * Holds the page tray for the enrollment page: normalizes each photo, creates
 * the scan lazily on the first page, uploads at most two pages at a time with
 * retries, polls while the server is still reading a page, reads the pages,
 * attaches the result at enrollment, and offers to restore a scan after a
 * reload.
 *
 * Privacy: photos live only in memory (Blobs and object URLs in a ref, never in
 * React state that is serialized anywhere). `sessionStorage` holds the scan id
 * and nothing else. Never log page data or results; a warning may carry an
 * error code.
 *
 * Inert when `enabled` is false: no request, no storage, every action a no-op.
 *
 * Removed pages never reach the result: after every server view, and always
 * right before a read, any page the tray no longer holds but the server still
 * lists as active is deleted there; a read waits until none is left.
 *
 * An expired scan (any 410): the scan id is forgotten and a fresh scan starts
 * at once. Pages that still have their photo are sent again under new client
 * page ids (the nurse does not retake them); pages without a photo (restored
 * after a reload) are dropped and the tray says the photos expired. A read
 * that hit the expiry runs again by itself once the pages are back and good.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  attachEnrollmentScan,
  createEnrollmentScan,
  discardEnrollmentScan,
  errorInfo,
  extractEnrollmentScan,
  getEnrollmentScan,
  removeEnrollmentScanPage,
  uploadEnrollmentScanPage,
} from '../../api/enrollment-scans';
import type { ScanEditedSections, ScanSource, ScanView } from '../../api/enrollment-scans';
import { ImagePrepareError, normalizeImageFile } from './image-normalize';
import {
  busyOf,
  canRead as selectCanRead,
  initialScanState,
  nextToUpload,
  orphanServerPageIds,
  scanReducer,
  shouldAutoRead,
} from './scan-model';
import type { ModelPage, ScanUiState } from './scan-model';
import type { NormalizedImage, UseEnrollmentScan } from './types';
import {
  CLEANUP_RETRY_DELAYS_MS,
  DISCARD_RETRY_DELAYS_MS,
  POLL_READING_MAX_MS,
  OFFLINE_WAIT_MAX_MS,
  POLL_READING_MS,
  SLOW_NETWORK_CONCURRENCY,
  UPLOAD_CONCURRENCY,
  deleteLeftNothing,
  isExpired,
  localErrorFor,
  newClientPageId,
  retryDelayMs,
  shouldRetry,
  shouldRetryDiscard,
} from './upload-policy';

const STORAGE_KEY = 'medcomm.enrollmentScan.v1';
const RESTORABLE: ReadonlySet<ScanView['status']> = new Set(['open', 'extracted', 'failed']);

interface PageMedia {
  blob: Blob;
  thumbUrl: string | null;
  fullUrl: string | null;
}

function readStoredId(): string | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { scanId?: unknown };
    return typeof parsed?.scanId === 'string' && parsed.scanId ? parsed.scanId : null;
  } catch {
    return null;
  }
}

function storeId(scanId: string): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ scanId }));
  } catch {
    // Storage blocked: a reload simply cannot offer to restore.
  }
}

function clearStoredId(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

function makeUrl(blob: Blob | null): string | null {
  if (!blob || blob.size === 0) return null;
  try {
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

function revokeUrl(url: string | null): void {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Already gone.
  }
}

let localCounter = 0;
function newLocalId(): string {
  localCounter += 1;
  return `local-${Date.now().toString(36)}-${localCounter}`;
}

function warn(event: string, error: unknown): void {
  const { status, code } = errorInfo(error);
  console.warn(`[enrollment-scan] ${event}`, { status, code });
}

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/**
 * Nov 6, 2026 (slow ED Wi-Fi): while the device says it is offline, wait for
 * the connection to come back (or `maxMs`) instead of spending an attempt.
 * Resolves at once when the device is online.
 */
function waitForOnline(maxMs: number): Promise<void> {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      window.removeEventListener('online', done);
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, maxMs);
    window.addEventListener('online', done);
  });
}

type TypedName = { typedFirstName?: string; typedLastName?: string };
type CleanupOutcome = 'clean' | 'left' | 'unknown';

/** Scans whose discard is being retried; module level so a retry outlives the page. */
const pendingDiscards = new Set<string>();

/**
 * Discards a scan, best effort. A scan the server is still reading or
 * attaching (409 SCAN_BUSY), a network error or a server error is tried again
 * a few times, so Start over during a read does not leave the papers' text on
 * the server until the 12 hour expiry. Resolves after the first try.
 */
/** "First Last" from the typed name sent with a read, or null when none was typed. */
function typedNameText(typed: TypedName): string | null {
  const text = [typed.typedFirstName, typed.typedLastName].filter(Boolean).join(' ').trim();
  return text || null;
}

async function discardWithRetry(scanId: string, opts: { keepalive?: boolean } = {}): Promise<void> {
  if (pendingDiscards.has(scanId)) return;
  pendingDiscards.add(scanId);
  const attemptOnce = async (attempt: number): Promise<void> => {
    try {
      // Only the first try can still be leaving with the page; later tries run while it is alive.
      await discardEnrollmentScan(scanId, attempt === 1 && opts.keepalive ? { keepalive: true } : {});
      pendingDiscards.delete(scanId);
    } catch (error) {
      const { status, code } = errorInfo(error);
      if (shouldRetryDiscard({ status, code, attempt })) {
        warn('discard_retry', error);
        window.setTimeout(() => void attemptOnce(attempt + 1), DISCARD_RETRY_DELAYS_MS[attempt - 1]);
        return;
      }
      pendingDiscards.delete(scanId);
      if (status !== 404 && status !== 410) warn('discard_failed', error);
    }
  };
  await attemptOnce(1);
}

export function useEnrollmentScan(opts: { enabled: boolean; maxPages: number }): UseEnrollmentScan {
  const { enabled, maxPages } = opts;
  const [state, dispatch] = useReducer(scanReducer, initialScanState);

  const stateRef = useRef<ScanUiState>(state);
  stateRef.current = state;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const maxPagesRef = useRef(maxPages);
  maxPagesRef.current = maxPages;

  /** Photos by localId. Dropped (and their object URLs revoked) when the page leaves the tray. */
  const mediaRef = useRef(new Map<string, PageMedia>());
  /** Bumped on every reset and when a scan expires; late server answers from an older generation are ignored. */
  const genRef = useRef(0);
  /** Bumped on every reset only (not on expiry): photos still being prepared keep going into a fresh scan. */
  const trayGenRef = useRef(0);
  /** Local ids added whose page may not be in the committed state yet; the media sweep skips them. */
  const freshRef = useRef(new Set<string>());
  /** The name typed on the form, for the read armed by Done. */
  const autoReadTypedRef = useRef<TypedName>({});
  /** A retry of the removed-page cleanup, when a delete failed. */
  const cleanupRef = useRef<{ timer: number | null; tries: number }>({ timer: null, tries: 0 });
  const inFlightRef = useRef(new Set<string>());
  const creatingRef = useRef(false);
  // Nov 6, 2026: after a network failure the rest of the scan uploads one page at a time.
  const slowNetworkRef = useRef(false);
  // Uploads currently waiting for the device to come back online (the tray says so).
  const offlineWaitsRef = useRef(0);
  const [waitingForNetwork, setWaitingForNetwork] = useState(false);
  const waitOnline = useCallback(async () => {
    if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
    offlineWaitsRef.current += 1;
    setWaitingForNetwork(true);
    try {
      await waitForOnline(OFFLINE_WAIT_MAX_MS);
    } finally {
      offlineWaitsRef.current -= 1;
      if (offlineWaitsRef.current === 0) setWaitingForNetwork(false);
    }
  }, []);
  const sourceRef = useRef<ScanSource | null>(null);
  const pollRef = useRef<{ timer: number | null; gen: number } | null>(null);

  const findPage = (localId: string): ModelPage | undefined =>
    stateRef.current.pages.find((p) => p.localId === localId);

  const dropMedia = useCallback((localId: string) => {
    const media = mediaRef.current.get(localId);
    if (!media) return;
    revokeUrl(media.thumbUrl);
    revokeUrl(media.fullUrl);
    mediaRef.current.delete(localId);
  }, []);

  const dropAllMedia = useCallback(() => {
    for (const localId of Array.from(mediaRef.current.keys())) dropMedia(localId);
  }, [dropMedia]);

  const stopPolling = useCallback(() => {
    const poll = pollRef.current;
    if (poll?.timer !== null && poll?.timer !== undefined) window.clearTimeout(poll.timer);
    pollRef.current = null;
  }, []);

  const stopCleanupRetry = useCallback(() => {
    const cleanup = cleanupRef.current;
    if (cleanup.timer !== null) window.clearTimeout(cleanup.timer);
    cleanupRef.current = { timer: null, tries: 0 };
  }, []);

  /** Back to an empty tray: revoke every photo, forget the scan, ignore late answers. */
  const resetAll = useCallback(() => {
    genRef.current += 1;
    trayGenRef.current += 1;
    stopPolling();
    stopCleanupRetry();
    dropAllMedia();
    freshRef.current.clear();
    inFlightRef.current.clear();
    creatingRef.current = false;
    sourceRef.current = null;
    autoReadTypedRef.current = {};
    clearStoredId();
    // Visible to synchronous readers at once (an unmount in the same update must not see the old scan).
    stateRef.current = scanReducer(stateRef.current, { type: 'reset' });
    dispatch({ type: 'reset' });
  }, [dropAllMedia, stopPolling, stopCleanupRetry]);

  /** Keeps a just-added photo safe from the sweep below until its page is in the committed state. */
  const holdMedia = (localId: string, media: PageMedia) => {
    mediaRef.current.set(localId, media);
    freshRef.current.add(localId);
  };

  // Photos are revoked explicitly on remove, replace, reset, expiry and unmount. This sweep only
  // catches pages a server view dropped (removed elsewhere), and never touches a photo added since
  // the last commit (its page may simply not be in this render's list yet).
  useEffect(() => {
    const live = new Set(state.pages.map((p) => p.localId));
    for (const localId of Array.from(freshRef.current)) {
      if (live.has(localId)) freshRef.current.delete(localId);
    }
    for (const localId of Array.from(mediaRef.current.keys())) {
      if (!live.has(localId) && !freshRef.current.has(localId)) dropMedia(localId);
    }
  }, [state.pages, dropMedia]);

  // On unmount: revoke every photo, and discard the scan (and a pending restore offer). Leaving
  // Enroll inside the app without enrolling must never offer these papers on the next enrollment.
  // A reload does not unmount (React never runs this on pagehide), so the stored id survives it
  // and the restore offer still works. A StrictMode test unmount runs before any scan exists,
  // so it finds nothing to discard; a scan that was attached or reset is already cleared from
  // stateRef by resetAll.
  useEffect(() => {
    const media = mediaRef.current;
    const cleanup = cleanupRef;
    return () => {
      const current = stateRef.current;
      const ids = Array.from(
        new Set([current.scanId, current.restoreView?.id].filter((id): id is string => Boolean(id)))
      );
      if (ids.length > 0) {
        clearStoredId();
        for (const id of ids) void discardWithRetry(id);
      }
      genRef.current += 1;
      trayGenRef.current += 1;
      const poll = pollRef.current;
      if (poll?.timer !== null && poll?.timer !== undefined) window.clearTimeout(poll.timer);
      pollRef.current = null;
      if (cleanup.current.timer !== null) window.clearTimeout(cleanup.current.timer);
      for (const entry of media.values()) {
        revokeUrl(entry.thumbUrl);
        revokeUrl(entry.fullUrl);
      }
      media.clear();
    };
  }, []);

  // ---------------------------------------------------------------------
  // Server calls
  // ---------------------------------------------------------------------

  /**
   * The scan expired on the server (410). Forget it and start a fresh scan at
   * once, re-sending every page that still has its photo under a new client
   * page id. `rearmRead` (a read hit the expiry) reads again once they are back.
   */
  const handleExpired = useCallback(
    (gen: number, rearmRead?: TypedName) => {
      if (gen !== genRef.current) return; // already handled
      genRef.current += 1;
      stopPolling();
      stopCleanupRetry();
      inFlightRef.current.clear();
      creatingRef.current = false;
      clearStoredId();
      const keep: Array<{ localId: string; clientPageId: string }> = [];
      for (const page of stateRef.current.pages) {
        if (mediaRef.current.has(page.localId) || page.stage === 'preparing') {
          keep.push({ localId: page.localId, clientPageId: newClientPageId() });
        } else {
          dropMedia(page.localId);
        }
      }
      if (rearmRead) autoReadTypedRef.current = rearmRead;
      dispatch({ type: 'scan_expired', keep, armAutoRead: Boolean(rearmRead) });
    },
    [dropMedia, stopCleanupRetry, stopPolling]
  );

  /**
   * Deletes server pages the tray no longer holds. 'clean' when none is left
   * (a 404 counts as gone), 'left' when a delete failed, 'unknown' when the
   * scan was reset or expired meanwhile (a 410 starts a fresh scan).
   */
  const deleteOrphans = useCallback(
    async (scanId: string, pageIds: readonly string[], gen: number): Promise<CleanupOutcome> => {
      let outcome: CleanupOutcome = 'clean';
      for (const pageId of pageIds) {
        if (gen !== genRef.current) return 'unknown';
        try {
          const view = await removeEnrollmentScanPage(scanId, pageId);
          if (gen !== genRef.current) return 'unknown';
          dispatch({ type: 'scan_view', view });
        } catch (error) {
          if (gen !== genRef.current) return 'unknown';
          const { status } = errorInfo(error);
          if (deleteLeftNothing(status)) continue;
          if (isExpired(status)) {
            handleExpired(gen);
            return 'unknown';
          }
          warn('remove_page_failed', error);
          outcome = 'left';
        }
      }
      return outcome;
    },
    [handleExpired]
  );

  /**
   * Makes sure no page the tray no longer holds is active on the server.
   * With `view`, it starts from that view; without, it fetches the scan first.
   * 'left' keeps Read off (`cleanup_failed`); 'left' and 'unknown' try again
   * a few times on a timer. A read always runs this first, so a removed page
   * never reaches the result even when the flag is not set yet.
   */
  const runCleanupRef = useRef<(scanId: string, gen: number, view?: ScanView) => Promise<CleanupOutcome>>(
    async () => 'unknown'
  );
  const runCleanup = useCallback(
    async (scanId: string, gen: number, known?: ScanView): Promise<CleanupOutcome> => {
      let view: ScanView | null = known ?? null;
      if (!view) {
        try {
          view = await getEnrollmentScan(scanId);
        } catch (error) {
          if (gen !== genRef.current) return 'unknown';
          if (isExpired(errorInfo(error).status)) {
            handleExpired(gen);
            return 'unknown';
          }
          warn('cleanup_check_failed', error);
        }
        if (gen !== genRef.current) return 'unknown';
        if (view) dispatch({ type: 'scan_view', view });
      }
      let outcome: CleanupOutcome = 'unknown';
      if (view) {
        const orphans = orphanServerPageIds(stateRef.current, view);
        outcome = orphans.length === 0 ? 'clean' : await deleteOrphans(scanId, orphans, gen);
      }
      if (gen !== genRef.current) return 'unknown';
      if (outcome === 'clean') {
        stopCleanupRetry();
        dispatch({ type: 'cleanup_done' }); // a no-op unless Read was held
        return outcome;
      }
      if (outcome === 'left') dispatch({ type: 'cleanup_failed' });
      const cleanup = cleanupRef.current;
      if (cleanup.timer === null && cleanup.tries < CLEANUP_RETRY_DELAYS_MS.length) {
        const delay = CLEANUP_RETRY_DELAYS_MS[cleanup.tries];
        cleanup.tries += 1;
        cleanup.timer = window.setTimeout(() => {
          cleanupRef.current.timer = null;
          if (gen === genRef.current) void runCleanupRef.current(scanId, gen);
        }, delay);
      }
      return outcome;
    },
    [deleteOrphans, handleExpired, stopCleanupRetry]
  );
  runCleanupRef.current = runCleanup;

  /** Every server scan view goes through here: merge it, then remove what the tray no longer holds. */
  const applyView = useCallback(
    (view: ScanView, gen: number) => {
      if (gen !== genRef.current) return;
      dispatch({ type: 'scan_view', view });
      void runCleanup(view.id, gen, view);
    },
    [runCleanup]
  );

  const deleteServerPage = useCallback(
    async (scanId: string, pageId: string, gen: number) => {
      try {
        const view = await removeEnrollmentScanPage(scanId, pageId);
        applyView(view, gen);
      } catch (error) {
        if (gen !== genRef.current) return;
        const { status } = errorInfo(error);
        if (deleteLeftNothing(status)) return;
        if (isExpired(status)) {
          handleExpired(gen);
          return;
        }
        warn('remove_page_failed', error);
        // Look again: the cleanup deletes it, or keeps Read off and keeps trying.
        void runCleanup(scanId, gen);
      }
    },
    [applyView, handleExpired, runCleanup]
  );

  const startPolling = useCallback(() => {
    if (pollRef.current) return;
    const scanId = stateRef.current.scanId;
    if (!scanId) return;
    const gen = genRef.current;
    const startedAt = Date.now();
    const poll: { timer: number | null; gen: number } = { timer: null, gen };
    pollRef.current = poll;

    const finish = () => {
      if (pollRef.current === poll) pollRef.current = null;
    };
    const tick = async () => {
      if (gen !== genRef.current || pollRef.current !== poll) return finish();
      try {
        const view = await getEnrollmentScan(scanId);
        if (gen !== genRef.current || pollRef.current !== poll) return finish();
        applyView(view, gen);
        if (!view.pages.some((p) => p.status === 'reading')) return finish();
      } catch (error) {
        if (gen === genRef.current && isExpired(errorInfo(error).status)) {
          finish();
          handleExpired(gen);
          return;
        }
        warn('poll_failed', error);
      }
      if (Date.now() - startedAt >= POLL_READING_MAX_MS) {
        finish();
        for (const page of stateRef.current.pages) {
          if (page.stage === 'reading') dispatch({ type: 'upload_failed', localId: page.localId, error: 'interrupted' });
        }
        return;
      }
      poll.timer = window.setTimeout(() => void tick(), POLL_READING_MS);
    };
    poll.timer = window.setTimeout(() => void tick(), POLL_READING_MS);
  }, [applyView, handleExpired]);

  const ensureScan = useCallback(async () => {
    if (creatingRef.current || stateRef.current.scanId) return;
    creatingRef.current = true;
    const gen = genRef.current;
    dispatch({ type: 'create_started' });
    try {
      // Nov 6, 2026: a slow connection gets the same retries as a page upload.
      const view = await (async (): Promise<ScanView> => {
        for (let attempt = 1; ; attempt += 1) {
          await waitOnline();
          try {
            return await createEnrollmentScan(sourceRef.current ?? 'upload');
          } catch (error) {
            const { status } = errorInfo(error);
            if (status === null) slowNetworkRef.current = true;
            if (gen !== genRef.current || !shouldRetry({ status, attempt })) throw error;
            await sleep(retryDelayMs(attempt));
          }
        }
      })();
      if (gen !== genRef.current) {
        // Started over while creating: the new scan is not wanted.
        void discardWithRetry(view.id);
        return;
      }
      storeId(view.id);
      dispatch({ type: 'scan_created', view });
    } catch (error) {
      if (gen !== genRef.current) return;
      warn('create_failed', error);
      const { status } = errorInfo(error);
      dispatch({ type: 'create_failed', error: status === 401 ? 'signed_out' : 'create_failed' });
    } finally {
      if (gen === genRef.current) creatingRef.current = false;
    }
  }, [waitOnline]);

  const runUpload = useCallback(
    async (localId: string, scanId: string, gen: number) => {
      let attempt = 0;
      try {
        for (;;) {
          if (gen !== genRef.current) return;
          const page = findPage(localId);
          if (!page) return; // removed before it could start
          const media = mediaRef.current.get(localId);
          if (!media) {
            dispatch({ type: 'upload_failed', localId, error: 'decode_failed' });
            return;
          }
          await waitOnline();
          if (gen !== genRef.current) return;
          if (!findPage(localId)) return;
          attempt += 1;
          dispatch({ type: 'upload_started', localId });
          try {
            const res = await uploadEnrollmentScanPage(scanId, media.blob, {
              clientPageId: page.clientPageId,
              replacesPageId: page.replacesPageId ?? undefined,
            });
            if (gen !== genRef.current) return;
            const stillThere = Boolean(findPage(localId));
            dispatch({ type: 'upload_succeeded', localId, page: res.page, scan: res.scan });
            if (!stillThere) {
              // Removed while it was uploading: the server has it now, so remove it there too.
              void deleteServerPage(scanId, res.page.id, gen);
            } else {
              void runCleanup(scanId, gen, res.scan);
            }
            return;
          } catch (error) {
            if (gen !== genRef.current) return;
            const info = errorInfo(error);
            if (isExpired(info.status)) {
              handleExpired(gen);
              return;
            }
            // A network error or timeout: slow Wi-Fi, so one upload at a time from here on.
            if (info.status === null) slowNetworkRef.current = true;
            if (findPage(localId) && shouldRetry({ status: info.status, attempt })) {
              await sleep(retryDelayMs(attempt));
              continue;
            }
            warn('upload_failed', error);
            if (!findPage(localId)) {
              // Removed while it was uploading and the upload then failed or timed out: the server
              // may still have created the page. Look, and delete it if it is there.
              void runCleanup(scanId, gen);
              return;
            }
            dispatch({ type: 'upload_failed', localId, error: localErrorFor(info) });
            return;
          }
        }
      } finally {
        // An expiry or a reset cleared the set already; a newer upload of this page may be in it now.
        if (gen === genRef.current) inFlightRef.current.delete(localId);
      }
    },
    [deleteServerPage, handleExpired, runCleanup, waitOnline]
  );

  // A page the server is still reading under an earlier request (a duplicate, or a restored scan): poll.
  useEffect(() => {
    if (!enabled || !state.scanId || pollRef.current) return;
    if (state.pages.some((p) => p.stage === 'reading')) startPolling();
  }, [state, enabled, startPolling]);

  // The upload queue: create the scan when the first page is ready, then run at most two uploads at once.
  useEffect(() => {
    if (!enabled) return;
    if (!state.scanId) {
      if (!state.starting && state.pages.some((p) => p.stage === 'queued')) void ensureScan();
      return;
    }
    const gen = genRef.current;
    const concurrency = slowNetworkRef.current ? SLOW_NETWORK_CONCURRENCY : UPLOAD_CONCURRENCY;
    for (const page of nextToUpload(state, concurrency)) {
      if (inFlightRef.current.has(page.localId)) continue;
      inFlightRef.current.add(page.localId);
      void runUpload(page.localId, state.scanId, gen);
    }
  }, [state, enabled, ensureScan, runUpload]);

  // ---------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------

  const read = useCallback(
    async (typed: TypedName) => {
      const current = stateRef.current;
      if (!enabledRef.current || !current.scanId || current.extracting) return;
      const scanId = current.scanId;
      const gen = genRef.current;
      const name = typed ?? {};
      dispatch({ type: 'extract_started', typedName: typedNameText(name) });
      // First make sure no page the nurse removed is still active on the server; extraction reads every active page.
      const cleanup = await runCleanup(scanId, gen);
      if (gen !== genRef.current) return; // reset, or the scan expired (a fresh one is on its way)
      if (cleanup !== 'clean') {
        // Never extract while a removed page may still be there. 'left' also keeps Read off until it is gone.
        dispatch({ type: 'extract_failed', error: 'failed' });
        return;
      }
      try {
        const view = await extractEnrollmentScan(scanId, name);
        if (gen !== genRef.current) return;
        dispatch({ type: 'extract_succeeded', view });
      } catch (error) {
        if (gen !== genRef.current) return;
        warn('extract_failed', error);
        const info = errorInfo(error);
        if (isExpired(info.status)) {
          handleExpired(gen, name);
          return;
        }
        const readError = info.code === 'NO_READABLE_PAGES' ? 'no_readable_pages' : 'failed';
        dispatch({ type: 'extract_failed', error: readError });
      }
    },
    [handleExpired, runCleanup]
  );

  // The auto-read armed by Done in the camera, with the name typed on the form then.
  useEffect(() => {
    if (!enabled || !shouldAutoRead(state)) return;
    dispatch({ type: 'disarm_auto_read' });
    void read(autoReadTypedRef.current);
  }, [state, enabled, read]);

  /** Takes the retake target (if any) for the next photo. */
  const takeRetakeTarget = (): string | null => {
    const target = stateRef.current.retakeTarget;
    if (!target || !findPage(target)) return null;
    return target;
  };

  const roomLeft = (): number => Math.max(0, maxPagesRef.current - stateRef.current.pages.length);

  /** A new page drops a pending restore offer (add_local): that earlier scan is discarded, not left behind. */
  const discardOfferedScan = () => {
    const current = stateRef.current;
    const offered = current.restoreView;
    if (!offered || offered.id === current.scanId) return;
    clearStoredId();
    void discardWithRetry(offered.id);
  };

  const addCaptured = useCallback((image: NormalizedImage, source: ScanSource) => {
    if (!enabledRef.current) return;
    sourceRef.current = sourceRef.current ?? source;
    const replacesLocalId = takeRetakeTarget();
    if (!replacesLocalId && roomLeft() <= 0) return;
    discardOfferedScan();
    const localId = newLocalId();
    const thumbUrl = makeUrl(image.thumb);
    const fullUrl = makeUrl(image.blob);
    holdMedia(localId, { blob: image.blob, thumbUrl, fullUrl });
    if (replacesLocalId) dropMedia(replacesLocalId); // the retaken page's photo is replaced
    dispatch({
      type: 'add_local',
      localId,
      clientPageId: newClientPageId(),
      prepared: true,
      thumbUrl,
      fullUrl,
      replacesLocalId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads refs only
  }, []);

  const addImages = useCallback(async (files: Blob[], source: ScanSource) => {
    if (!enabledRef.current || files.length === 0) return;
    sourceRef.current = sourceRef.current ?? source;
    const gen = trayGenRef.current;
    let replacesLocalId = takeRetakeTarget();
    let room = roomLeft();
    const pending: Array<{ localId: string; file: Blob }> = [];
    discardOfferedScan(); // every file below becomes a page (add_local)
    for (const file of files) {
      const localId = newLocalId();
      if (replacesLocalId) {
        dropMedia(replacesLocalId); // the retaken page's photo is replaced
        dispatch({ type: 'add_local', localId, clientPageId: newClientPageId(), prepared: false, replacesLocalId });
        replacesLocalId = null;
        pending.push({ localId, file });
        continue;
      }
      if (room <= 0) {
        // Over the page limit: shown as a failed card the nurse can remove; never uploaded.
        dispatch({ type: 'add_local', localId, clientPageId: newClientPageId(), prepared: false, error: 'page_limit' });
        continue;
      }
      room -= 1;
      dispatch({ type: 'add_local', localId, clientPageId: newClientPageId(), prepared: false });
      pending.push({ localId, file });
    }
    for (const { localId, file } of pending) {
      if (gen !== trayGenRef.current) return;
      try {
        const image = await normalizeImageFile(file);
        if (gen !== trayGenRef.current) return;
        if (!findPage(localId)) continue; // removed while it was being prepared
        const thumbUrl = makeUrl(image.thumb);
        const fullUrl = makeUrl(image.blob);
        holdMedia(localId, { blob: image.blob, thumbUrl, fullUrl });
        dispatch({ type: 'prepared', localId, thumbUrl, fullUrl });
      } catch (error) {
        if (gen !== trayGenRef.current) return;
        const kind = error instanceof ImagePrepareError ? error.kind : 'decode_failed';
        console.warn('[enrollment-scan] prepare_failed', { code: kind });
        dispatch({ type: 'prepare_failed', localId, error: kind });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads refs only
  }, []);

  const finishCapture = useCallback((typed?: TypedName) => {
    if (!enabledRef.current) return;
    autoReadTypedRef.current = typed ?? {};
    dispatch({ type: 'arm_auto_read' });
  }, []);

  const retake = useCallback((localId: string) => {
    if (!enabledRef.current) return;
    dispatch({ type: 'retake_target', localId });
  }, []);

  const cancelRetake = useCallback(() => {
    if (!enabledRef.current) return;
    dispatch({ type: 'retake_target', localId: null });
  }, []);

  const remove = useCallback(
    async (localId: string) => {
      if (!enabledRef.current) return;
      const page = findPage(localId);
      if (!page) return;
      const scanId = stateRef.current.scanId;
      const gen = genRef.current;
      dispatch({ type: 'remove_local', localId });
      dropMedia(localId);
      if (!scanId) return;
      const serverIds = [page.view?.id, page.replacesPageId].filter((id): id is string => Boolean(id));
      for (const pageId of Array.from(new Set(serverIds))) {
        await deleteServerPage(scanId, pageId, gen);
      }
    },
    [deleteServerPage, dropMedia]
  );

  const retry = useCallback((localId: string) => {
    if (!enabledRef.current) return;
    const page = findPage(localId);
    if (!page || page.stage !== 'failed' || !mediaRef.current.has(localId)) return;
    // A page the server has (failed there) is re-sent as a replacement under a new id;
    // one it never saw keeps its id, so a request that did land is not counted twice.
    const clientPageId = page.view ? newClientPageId() : page.clientPageId;
    dispatch({ type: 'retry_page', localId, clientPageId });
  }, []);

  const startOver = useCallback(async (opts?: { keepalive?: boolean }) => {
    if (!enabledRef.current) return;
    const current = stateRef.current;
    // The scan in the tray and the one a pending restore offer is about (the same one, or another).
    const ids = Array.from(
      new Set([current.scanId, current.restoreView?.id].filter((id): id is string => Boolean(id)))
    );
    resetAll();
    await Promise.all(ids.map((id) => discardWithRetry(id, { keepalive: opts?.keepalive })));
  }, [resetAll]);

  // On mount (once enabled): offer to restore a scan from before a reload.
  useEffect(() => {
    if (!enabled) return;
    const scanId = readStoredId();
    if (!scanId) return;
    let cancelled = false;
    getEnrollmentScan(scanId)
      .then((view) => {
        if (cancelled) return;
        const current = stateRef.current;
        if (current.scanId || current.pages.length > 0) {
          // A new scan started before the offer could be shown: this earlier one is not wanted.
          if (view.id !== current.scanId) {
            if (!current.scanId) clearStoredId(); // still this earlier scan's id; the new one stores its own
            void discardWithRetry(view.id);
          }
          return;
        }
        if (RESTORABLE.has(view.status) && view.pages.some((p) => p.status !== 'removed')) {
          dispatch({ type: 'restore_offer', view });
        } else {
          clearStoredId();
        }
      })
      .catch((error) => {
        if (cancelled) return;
        const { status } = errorInfo(error);
        if (status === 404 || status === 410) clearStoredId();
        else warn('restore_check_failed', error);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const acceptRestore = useCallback(async () => {
    if (!enabledRef.current) return;
    const offered = stateRef.current.restoreView;
    if (!offered) return;
    const gen = genRef.current;
    let view: ScanView = offered;
    try {
      view = await getEnrollmentScan(offered.id);
    } catch (error) {
      const { status } = errorInfo(error);
      if (status === 404 || status === 410) {
        if (gen === genRef.current) resetAll();
        return;
      }
      warn('restore_failed', error);
    }
    if (gen !== genRef.current) return;
    if (!RESTORABLE.has(view.status)) {
      resetAll();
      return;
    }
    dispatch({ type: 'restore_accepted', view });
    void runCleanup(view.id, gen, view);
  }, [resetAll, runCleanup]);

  const declineRestore = useCallback(async () => {
    if (!enabledRef.current) return;
    const offered = stateRef.current.restoreView;
    resetAll();
    if (offered) await discardWithRetry(offered.id);
  }, [resetAll]);

  const attach = useCallback<UseEnrollmentScan['attach']>(
    async (patientId: string, attachOpts?: { confirmSamePatient?: boolean; edited?: ScanEditedSections }) => {
      const scanId = stateRef.current.scanId;
      if (!enabledRef.current || !scanId) return { ok: false, reason: 'failed' };
      dispatch({ type: 'attach_started' });
      try {
        await attachEnrollmentScan(scanId, patientId, attachOpts ?? {});
        clearStoredId();
        return { ok: true };
      } catch (error) {
        warn('attach_failed', error);
        const { status, code } = errorInfo(error);
        if (status === 410) return { ok: false, reason: 'expired' };
        if (status === 409 && code === 'MIXED_PAPERS') return { ok: false, reason: 'mixed_papers' };
        return { ok: false, reason: 'failed' };
      } finally {
        dispatch({ type: 'attach_finished' });
      }
    },
    []
  );

  const clearAfterEnroll = useCallback(() => {
    if (!enabledRef.current) return;
    resetAll();
  }, [resetAll]);

  // ---------------------------------------------------------------------
  // The public shape
  // ---------------------------------------------------------------------

  return useMemo<UseEnrollmentScan>(() => {
    const live = enabled;
    return {
      enabled: live,
      scanId: live ? state.scanId : null,
      pages: live ? state.pages : [],
      activeCount: live ? state.pages.length : 0,
      maxPages,
      busy: live ? busyOf(state) : 'idle',
      canRead: live ? selectCanRead(state) : false,
      // An expired scan with nothing left to re-send still shows the tray, so the nurse sees why.
      hasScan: live ? state.scanId !== null || state.pages.length > 0 || state.readError === 'expired' : false,
      result: live ? state.result : null,
      resultVersion: state.resultVersion,
      readError: live ? state.readError : null,
      typedAtRead: live && state.result ? state.typedAtRead : null,
      restoreOffer: live ? state.restoreOffer : null,
      retakeTarget: live ? state.retakeTarget : null,
      waitingForNetwork: live ? waitingForNetwork : false,
      addImages,
      addCaptured,
      finishCapture,
      retake,
      cancelRetake,
      remove,
      retry,
      read,
      startOver,
      acceptRestore,
      declineRestore,
      attach,
      clearAfterEnroll,
    };
  }, [
    enabled, maxPages, state, waitingForNetwork, addImages, addCaptured, finishCapture, retake, cancelRetake, remove, retry,
    read, startOver, acceptRestore, declineRestore, attach, clearAfterEnroll,
  ]);
}
