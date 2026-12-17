/**
 * Enrollment scan: the every-minute sweep (PLAN section 3.11). Owner: Agent A.
 *
 * In this order, at most SCAN_LIMITS.sweepBatch rows per step:
 *   1. expire scans past expires_at (this clears their PHI);
 *   2. reset scans stuck in extracting to failed ('interrupted');
 *   3. send scans stuck in attaching back to extracted;
 *   4. reset pages stuck in reading to failed ('interrupted');
 *   5. clear PHI left on closed scans (a clear that failed at close, or a page
 *      read that landed after it); phiCleared counts only scans left with no text.
 *
 * Runs whether the kill switch is on or off: its job is to clear text this
 * feature already stored. Reads go through ports.scanStore list methods; every
 * write goes through state.ts. Never throws: an error is logged as
 * enrollment_scan.sweep_failed with the error name, and the counts so far are
 * returned. Logs carry counts only.
 */
import type { EnrollmentScanPorts } from '../../../../../packages/triage/src/enrollment-scan/types';
import { SCAN_LIMITS } from '../../../../../packages/triage/src/enrollment-scan/types';
import {
  clearLeftoverPhi,
  expireScan,
  resetStaleAttaching,
  resetStaleExtracting,
  resetStaleReading,
} from '../../../../../packages/triage/src/enrollment-scan/state';
import { CLOSED } from '../../../../../packages/triage/src/enrollment-scan/state-rules';
import { resolveEnrollmentScanPorts } from './ports';

export interface EnrollmentScanSweepCounts {
  expired: number;
  staleExtracting: number;
  staleAttaching: number;
  staleReading: number;
  phiCleared: number;
}

function errorName(err: unknown): string {
  if (err instanceof Error) return err.name || 'Error';
  return 'unknown';
}

function before(now: Date, ms: number): Date {
  return new Date(now.getTime() - ms);
}

/**
 * After clearLeftoverPhi: the scan is closed and holds no text, on the scan or
 * on any page. Only then does the step count it (a scan that is missing or not
 * closed is left as it was, so it is not counted).
 */
async function phiNowCleared(store: EnrollmentScanPorts['scanStore'], scanId: string): Promise<boolean> {
  const after = await store.findScanById(scanId);
  if (!after || !(CLOSED as readonly string[]).includes(after.status)) return false;
  if (after.phiClearedAt === null || after.combinedText !== null || after.parsed !== null || after.result !== null) {
    return false;
  }
  const pages = await store.listPages(scanId);
  return pages.every((p) => p.text === null);
}

export async function runEnrollmentScanSweep(
  opts: { now?: Date } = {},
  overrides: Partial<EnrollmentScanPorts> = {}
): Promise<EnrollmentScanSweepCounts> {
  const counts: EnrollmentScanSweepCounts = {
    expired: 0,
    staleExtracting: 0,
    staleAttaching: 0,
    staleReading: 0,
    phiCleared: 0,
  };
  let ports: EnrollmentScanPorts | null = null;
  try {
    ports = resolveEnrollmentScanPorts(overrides);
    const store = ports.scanStore;
    const now = opts.now ?? ports.now();
    const batch = SCAN_LIMITS.sweepBatch;

    for (const scan of await store.listExpirable(now, batch)) {
      if (await expireScan(store, { scan, now })) counts.expired += 1;
    }
    for (const scan of await store.listStaleExtracting(before(now, SCAN_LIMITS.staleExtractingMs), batch)) {
      if (await resetStaleExtracting(store, { scan, now })) counts.staleExtracting += 1;
    }
    for (const scan of await store.listStaleAttaching(before(now, SCAN_LIMITS.staleAttachingMs), batch)) {
      if (await resetStaleAttaching(store, { scan, now })) counts.staleAttaching += 1;
    }
    for (const page of await store.listStaleReadingPages(before(now, SCAN_LIMITS.staleReadingMs), batch)) {
      if (await resetStaleReading(store, { pageId: page.id, now })) counts.staleReading += 1;
    }
    for (const scan of await store.listClosedWithPhi(batch)) {
      await clearLeftoverPhi(store, { scanId: scan.id, now });
      if (await phiNowCleared(store, scan.id)) counts.phiCleared += 1;
    }
  } catch (err) {
    try {
      ports?.log.error('sweep_failed', { error: errorName(err), ...counts });
    } catch {
      // Logging must never make the sweep throw.
    }
    return counts;
  }

  if (Object.values(counts).some((n) => n > 0)) {
    try {
      ports?.log.info('sweep', { ...counts });
    } catch {
      // Logging must never make the sweep throw.
    }
  }
  return counts;
}
