/**
 * FEATURE_DISCHARGE_PHOTOS: the background pass (plan 3.5).
 *
 * Rides the every-minute pass (/api/cron/protocol-executor), one in-process
 * interval on the long-lived server, and kicks. Rules:
 * - Flag first: off returns { disabled: true } and touches nothing.
 * - Never throws. Every job is claimed in the database (compare-and-set);
 *   every packet write goes through state.ts, the one writer.
 * - Single-flight per process: a pass already running returns
 *   { skipped: 'in_flight' }.
 * - On Vercel (process.env.VERCEL) a pass ONLY reads pages: at most 2 pages,
 *   a 20 s budget, no recovery, no builds, no texts. Builds need the
 *   long-lived server.
 * - Never imports realtime.ts: live delivery is ports.liveDelivery and the
 *   dashboard event is ports.emit. The worker never sets a timer of its own
 *   for the settle window; it asks ports.kick(patientId, delayMs).
 * - Logs carry ids, counts, statuses and fixed codes only.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { MessageMedia, Patient } from '../../../../../packages/storage/src/schema';
import { insideSendWindow } from '../../../../../packages/triage/src/appointment-followup-plan';
import { toLanguage } from '../../../../../packages/triage/src/discharge-photos/copy';
import {
  isDischargePhotosEnabled,
  isDischargePhotosLanePatient,
  isLiveCallEnabled,
  settleMs,
} from '../../../../../packages/triage/src/discharge-photos/eligibility';
import {
  decideBuildOutcome,
  usableFacts,
  type BuildPageSummary,
} from '../../../../../packages/triage/src/discharge-photos/packet-rules';
import {
  beginPacketBuild,
  claimFollowup,
  expireStalePackets,
  finishPacketBuild,
  releaseFollowup,
  resetStaleBuilds,
  setFollowupResult,
} from '../../../../../packages/triage/src/discharge-photos/state';
import {
  EXTRACTION_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  LATE_FOLLOWUP_GIVE_UP_MS,
  PAGE_ISSUES,
  PAGE_READ_TIMEOUT_MS,
  PASS_BUDGET_MS,
  PHOTO_TOPICS,
  READ_CLAIM_STALE_MS,
  REPLY_WINDOW_MS,
  VERCEL_PASS_BUDGET_MS,
  VERCEL_PASS_MAX_PAGES,
  type BuildFactsResult,
  type BuildOutcome,
  type CareTeamReason,
  type DischargePhotoPacket,
  type DischargePhotoPassResult,
  type DischargePhotoPassSummary,
  type DischargePhotoPorts,
  type FollowupStatus,
  type PageIssue,
  type PageRead,
  type PhotoTopic,
} from '../../../../../packages/triage/src/discharge-photos/types';
import { notifyDischargePhotoOutcome, raiseDischargePhotoCareTeamItem } from './care-team';
import { buildFactsForPacket } from './facts-builder';
import { composeDischargePhotoFollowup, type FollowupOutcome } from './followup-composer';
import { sendDischargePhotoText } from './send';

const logger = createLogger('discharge-photos');

/** Pages read per pass on the long-lived server. */
const PAGES_PER_PASS = 20;
/** Packets built per pass. */
const BUILDS_PER_PASS = 10;
/** Deferred follow-ups handled per pass. */
const DEFERRED_PER_PASS = 20;
/** A build that errored after this many stale resets is finished as `failed` instead of retried. */
const MAX_BUILD_STALE_RESETS = 2;

/** Fail at once with these codes; every other error leaves the page pending (transient). */
const PERMANENT_PAGE_ERRORS = new Set(['too_large', 'unsupported_type', 'untrusted_host', 'not_paperwork', 'heic_unsupported']);

/**
 * A follow-up deferred to a live call that no call has claimed this long after
 * the build is texted anyway (the call could not deliver it).
 */
export const LIVE_NOTICE_UNCLAIMED_FALLBACK_MS = 90 * 1000;
/**
 * A live-notice claim older than this with no live call found (a process that
 * crashed before it could release it) no longer blocks the deferred text.
 */
export const LIVE_NOTICE_ABANDONED_MS = 10 * 60 * 1000;

let passInFlight = false;
/** A call arrived while a pass was running: run exactly one more pass after it. */
let rerunRequested: { partialPorts?: Partial<DischargePhotoPorts> } | null = null;
let rerunPromise: Promise<unknown> | null = null;

/** Test hook: clears the single-flight and rerun state. */
export function resetDischargePhotoWorkerForTests(): void {
  passInFlight = false;
  rerunRequested = null;
  rerunPromise = null;
}

/** Test hook: the rerun pass scheduled after an in-flight pass, if any. */
export function dischargePhotoRerunForTests(): Promise<unknown> | null {
  return rerunPromise;
}

/**
 * Start the one requested rerun on the next tick (unref'd timer, never on
 * Vercel, never throws). A full pass: the dropped calls may have been for
 * different patients.
 */
function scheduleRerun(request: { partialPorts?: Partial<DischargePhotoPorts> }): void {
  if (process.env.VERCEL) return;
  try {
    let resolveRun: (v: unknown) => void = () => undefined;
    rerunPromise = new Promise((resolve) => {
      resolveRun = resolve;
    });
    const timer = setTimeout(() => {
      processDueDischargePhotoWork({}, request.partialPorts)
        .catch(() => undefined)
        .then(resolveRun, resolveRun);
    }, 0);
    timer.unref?.();
  } catch {
    // never throws
  }
}

function emptySummary(): DischargePhotoPassSummary {
  return {
    pagesRead: 0,
    pagesFailed: 0,
    built: { ready: 0, needs_retake: 0, held: 0, failed: 0 },
    followupsSent: 0,
    followupsDeferred: 0,
    liveDeliveries: 0,
    expired: 0,
    staleReset: 0,
    durationMs: 0,
  };
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[a-z_]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : 'unknown';
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code, retryable: true })), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function ms(d: Date | string | null | undefined): number | null {
  if (!d) return null;
  const t = (d instanceof Date ? d : new Date(d)).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * One pass. Returns the summary, `{ disabled: true }` when the feature is off,
 * or `{ skipped: 'in_flight' }` when a pass is already running in this process.
 */
export async function processDueDischargePhotoWork(
  opts: { onlyPatientId?: string | null } = {},
  partialPorts?: Partial<DischargePhotoPorts>
): Promise<DischargePhotoPassResult> {
  if (!isDischargePhotosEnabled()) return { disabled: true };
  if (passInFlight) {
    // Work may have arrived after the running pass listed it: run once more.
    if (!process.env.VERCEL) rerunRequested = { partialPorts };
    return { skipped: 'in_flight' };
  }
  passInFlight = true;
  const startedAt = Date.now();
  const summary = emptySummary();
  try {
    const { resolveDischargePhotoPorts } = await import('./ports');
    const ports = resolveDischargePhotoPorts(partialPorts);
    await runPass(ports, opts?.onlyPatientId ?? null, startedAt, summary);
  } catch (error) {
    logger.warn('Discharge photo pass failed', {
      callflowEvent: 'discharge_photos.pass_failed',
      error: errorCode(error),
    });
  } finally {
    passInFlight = false;
    const rerun = rerunRequested;
    rerunRequested = null;
    if (rerun) scheduleRerun(rerun);
  }
  summary.durationMs = Date.now() - startedAt;
  if (summary.pagesRead + summary.pagesFailed + summary.expired + summary.staleReset > 0 || builtTotal(summary) > 0) {
    logger.info('Discharge photo pass', {
      callflowEvent: 'discharge_photos.pass',
      pagesRead: summary.pagesRead,
      pagesFailed: summary.pagesFailed,
      built: summary.built,
      followupsSent: summary.followupsSent,
      followupsDeferred: summary.followupsDeferred,
      liveDeliveries: summary.liveDeliveries,
      expired: summary.expired,
      staleReset: summary.staleReset,
      durationMs: summary.durationMs,
    });
  }
  return summary;
}

function builtTotal(s: DischargePhotoPassSummary): number {
  return s.built.ready + s.built.needs_retake + s.built.held + s.built.failed;
}

/** Start a pass for this patient now (long-lived server only; never on Vercel). */
export function kickDischargePhotoWork(patientId: string): void {
  if (process.env.VERCEL) return;
  void processDueDischargePhotoWork({ onlyPatientId: patientId }).catch(() => undefined);
}

// ============================================================================
// The pass
// ============================================================================

interface PassContext {
  ports: DischargePhotoPorts;
  onVercel: boolean;
  deadline: number;
  summary: DischargePhotoPassSummary;
  patients: Map<string, Patient | null>;
  eligible: Map<string, boolean>;
  activeCall: Map<string, boolean>;
}

async function runPass(
  ports: DischargePhotoPorts,
  onlyPatientId: string | null,
  startedAt: number,
  summary: DischargePhotoPassSummary
): Promise<void> {
  const onVercel = !!process.env.VERCEL;
  const ctx: PassContext = {
    ports,
    onVercel,
    deadline: startedAt + (onVercel ? VERCEL_PASS_BUDGET_MS : PASS_BUDGET_MS),
    summary,
    patients: new Map(),
    eligible: new Map(),
    activeCall: new Map(),
  };

  if (!onVercel) await recover(ctx);
  await readPages(ctx, onlyPatientId);
  if (onVercel) return;
  await buildPackets(ctx);
  await deferredFollowups(ctx);
}

function timeLeft(ctx: PassContext): boolean {
  return Date.now() < ctx.deadline;
}

async function loadPatient(ctx: PassContext, patientId: string): Promise<Patient | null> {
  if (ctx.patients.has(patientId)) return ctx.patients.get(patientId) ?? null;
  let patient: Patient | null = null;
  try {
    patient = await ctx.ports.patients.findById(patientId);
  } catch {
    patient = null;
  }
  ctx.patients.set(patientId, patient);
  return patient;
}

async function isEligible(ctx: PassContext, patientId: string): Promise<boolean> {
  const cached = ctx.eligible.get(patientId);
  if (cached !== undefined) return cached;
  const patient = await loadPatient(ctx, patientId);
  const eligible = await isDischargePhotosLanePatient(patient, ctx.ports);
  ctx.eligible.set(patientId, eligible);
  return eligible;
}

/** A live call the follow-up would defer to (only when the live-call switch is on). */
async function hasLiveCall(ctx: PassContext, patientId: string): Promise<boolean> {
  if (!isLiveCallEnabled()) return false;
  const cached = ctx.activeCall.get(patientId);
  if (cached !== undefined) return cached;
  let live = false;
  try {
    live = !!(await ctx.ports.sessions.findActiveForPatient(patientId));
  } catch {
    live = false;
  }
  ctx.activeCall.set(patientId, live);
  return live;
}

// ----------------------------------------------------------------------------
// Step 1: recover
// ----------------------------------------------------------------------------

async function recover(ctx: PassContext): Promise<void> {
  try {
    ctx.summary.staleReset += await resetStaleBuilds(ctx.ports);
  } catch (error) {
    logger.warn('Discharge photo stale-build reset failed', {
      callflowEvent: 'discharge_photos.stale_reset_failed',
      error: errorCode(error),
    });
  }
  try {
    ctx.summary.pagesFailed += await ctx.ports.media.failExhaustedPages(ctx.ports.now(), READ_CLAIM_STALE_MS);
  } catch (error) {
    logger.warn('Discharge photo exhausted-page sweep failed', {
      callflowEvent: 'discharge_photos.exhausted_pages_failed',
      error: errorCode(error),
    });
  }
  try {
    ctx.summary.expired += await expireStalePackets(ctx.ports);
  } catch (error) {
    logger.warn('Discharge photo expiry failed', {
      callflowEvent: 'discharge_photos.expire_failed',
      error: errorCode(error),
    });
  }
}

// ----------------------------------------------------------------------------
// Step 2: read pages
// ----------------------------------------------------------------------------

async function readPages(ctx: PassContext, onlyPatientId: string | null): Promise<void> {
  const { ports } = ctx;
  const limit = ctx.onVercel ? VERCEL_PASS_MAX_PAGES : PAGES_PER_PASS;
  let pending: MessageMedia[] = [];
  try {
    pending = await ports.media.listPendingPages({
      limit,
      onlyPatientId: onlyPatientId ?? undefined,
      now: ports.now(),
      staleMs: READ_CLAIM_STALE_MS,
    });
  } catch (error) {
    logger.warn('Discharge photo page list failed', {
      callflowEvent: 'discharge_photos.page_list_failed',
      error: errorCode(error),
    });
    return;
  }

  const finishedPackets = new Map<string, string>(); // packetId -> patientId
  let handled = 0;
  for (const page of pending) {
    if (handled >= limit || !timeLeft(ctx)) break;
    if (page.kind !== 'discharge_document' || !page.packetId) continue;
    let claimed = false;
    try {
      claimed = await ports.media.claimPageForReading(page.id, ports.now(), READ_CLAIM_STALE_MS);
    } catch {
      claimed = false;
    }
    if (!claimed) continue;
    handled += 1;
    const settled = await readOnePage(ctx, page);
    if (settled) finishedPackets.set(page.packetId, page.patientId);
  }

  // After the last page of a packet is read, schedule one pass for when its
  // settle window ends (long-lived server only).
  if (ctx.onVercel) return;
  for (const [packetId, patientId] of finishedPackets) {
    try {
      const pages = await ports.media.listPagesForPacket(packetId);
      if (pages.some((p) => p.extractionStatus === 'pending')) continue;
      const packet = await ports.packets.findById(packetId);
      if (!packet || packet.status !== 'collecting') continue;
      const lastPageAt = ms(packet.lastPageAt) ?? ports.now().getTime();
      const left = lastPageAt + settleMs(await hasLiveCall(ctx, patientId)) - ports.now().getTime();
      if (left > 0) ports.kick(patientId, left);
    } catch (error) {
      logger.warn('Discharge photo settle kick failed', {
        callflowEvent: 'discharge_photos.settle_kick_failed',
        packetId,
        error: errorCode(error),
      });
    }
  }
}

/**
 * Read one claimed page. Returns true when the page is settled (read or
 * permanently failed), false when it stays pending for a later pass.
 */
async function readOnePage(ctx: PassContext, page: MessageMedia): Promise<boolean> {
  const { ports } = ctx;
  const ids = { patientId: page.patientId, packetId: page.packetId, mediaId: page.id };
  try {
    if (!(await isEligible(ctx, page.patientId))) {
      await ports.media.setPageRead(page.id, { extractionStatus: 'skipped', extractionError: 'not_eligible' });
      logger.info('Discharge photo page skipped', { callflowEvent: 'discharge_photos.page_skipped', ...ids, code: 'not_eligible' });
      return true;
    }

    let fetched: Awaited<ReturnType<DischargePhotoPorts['fetchMedia']>>;
    let read: PageRead;
    try {
      fetched = await withTimeout(ports.fetchMedia(page.twilioMediaUrl), FETCH_TIMEOUT_MS + 1000, 'fetch_timeout');
      const prepared = await ports.prepareImage({ buffer: fetched.buffer, contentType: fetched.contentType });
      read = await withTimeout(ports.readPage(prepared, { patientId: page.patientId }), PAGE_READ_TIMEOUT_MS, 'read_timeout');
    } catch (error) {
      const code = errorCode(error);
      if (PERMANENT_PAGE_ERRORS.has(code)) {
        await ports.media.setPageRead(page.id, { extractionStatus: 'failed', extractionError: code });
        ctx.summary.pagesFailed += 1;
        logger.info('Discharge photo page failed', { callflowEvent: 'discharge_photos.page_failed', ...ids, code });
        return true;
      }
      // Transient: the page stays pending; its claim goes stale and a later pass retries.
      logger.warn('Discharge photo page read deferred', {
        callflowEvent: 'discharge_photos.page_retry',
        ...ids,
        code,
        attempt: page.readAttempts + 1,
      });
      return false;
    }

    const readQuality = {
      isPaperwork: !!read.isPaperwork,
      legibility: read.legibility,
      issues: Array.isArray(read.issues) ? read.issues : [],
      pageLabel: read.pageLabel ?? null,
    };
    const common = {
      readQuality,
      byteSize: Number.isFinite(fetched.byteSize) ? fetched.byteSize : null,
      contentSha256: typeof fetched.sha256 === 'string' ? fetched.sha256 : null,
      extractionModel: read.model ?? null,
    };

    if (!read.isPaperwork) {
      // Not paperwork: no text is saved and the row goes back to unclassified.
      await ports.media.setPageRead(page.id, {
        ...common,
        extractionStatus: 'failed',
        extractionError: 'not_paperwork',
        extractedText: null,
      });
      await ports.media.reclassify(page.id, 'discharge_document', 'unclassified');
      ctx.summary.pagesFailed += 1;
      logger.info('Discharge photo page failed', { callflowEvent: 'discharge_photos.page_failed', ...ids, code: 'not_paperwork' });
      return true;
    }

    const text = typeof read.text === 'string' ? read.text : '';
    if (!text.trim()) {
      await ports.media.setPageRead(page.id, {
        ...common,
        extractionStatus: 'failed',
        extractionError: 'read_failed',
        extractedText: null,
      });
      ctx.summary.pagesFailed += 1;
      logger.info('Discharge photo page failed', { callflowEvent: 'discharge_photos.page_failed', ...ids, code: 'read_failed' });
      return true;
    }

    await ports.media.setPageRead(page.id, { ...common, extractionStatus: 'succeeded', extractedText: text, extractionError: null });
    ctx.summary.pagesRead += 1;
    logger.info('Discharge photo page read', {
      callflowEvent: 'discharge_photos.page_read',
      ...ids,
      legibility: readQuality.legibility,
      issues: readQuality.issues.length,
    });
    return true;
  } catch (error) {
    logger.warn('Discharge photo page errored', { callflowEvent: 'discharge_photos.page_error', ...ids, code: errorCode(error) });
    return false;
  }
}

// ----------------------------------------------------------------------------
// Step 3: build packets
// ----------------------------------------------------------------------------

async function buildPackets(ctx: PassContext): Promise<void> {
  const { ports } = ctx;
  let candidates: DischargePhotoPacket[] = [];
  try {
    candidates = await ports.packets.listBuildable({
      now: ports.now(),
      minSettleMs: Math.min(settleMs(true), settleMs(false)),
      limit: BUILDS_PER_PASS,
    });
  } catch (error) {
    logger.warn('Discharge photo buildable list failed', {
      callflowEvent: 'discharge_photos.buildable_list_failed',
      error: errorCode(error),
    });
    return;
  }

  for (const packet of candidates) {
    if (!timeLeft(ctx)) break;
    try {
      await buildOnePacket(ctx, packet);
    } catch (error) {
      logger.warn('Discharge photo build errored', {
        callflowEvent: 'discharge_photos.build_error',
        packetId: packet.id,
        patientId: packet.patientId,
        error: errorCode(error),
      });
    }
  }
}

function pageSummary(page: MessageMedia): BuildPageSummary {
  const status = page.extractionStatus === 'succeeded' || page.extractionStatus === 'failed' ? page.extractionStatus : 'skipped';
  const hasText = status === 'succeeded' && typeof page.extractedText === 'string' && page.extractedText.trim() !== '';
  return { status, error: page.extractionError ?? null, hasText };
}

function qualityIssuesOf(pages: MessageMedia[]): PageIssue[] {
  const seen = new Set<PageIssue>();
  for (const page of pages) {
    for (const issue of page.readQuality?.issues ?? []) seen.add(issue);
  }
  return PAGE_ISSUES.filter((issue) => seen.has(issue));
}

async function buildOnePacket(ctx: PassContext, listed: DischargePhotoPacket): Promise<void> {
  const { ports } = ctx;
  if (listed.status !== 'collecting') return;
  const now = ports.now();
  const lastPageAt = ms(listed.lastPageAt);
  if (lastPageAt === null) return;
  const liveCall = await hasLiveCall(ctx, listed.patientId);
  if (now.getTime() - lastPageAt < settleMs(liveCall)) return;

  const pages = await ports.media.listPagesForPacket(listed.id);
  if (pages.some((p) => p.extractionStatus === 'pending')) return;

  const started = await beginPacketBuild(listed.id, listed.version, ports);
  if (!started.ok) return;
  const building = started.packet;
  const ids = { packetId: building.id, patientId: building.patientId };

  const textPages = pages.filter((p) => pageSummary(p).hasText);
  const pageTexts = textPages.map((p) => p.extractedText as string);

  let facts: BuildFactsResult | null = null;
  if (pageTexts.length > 0) {
    const patient = await loadPatient(ctx, building.patientId);
    if (!patient) {
      // Leave it `reading`; the stale-build reset returns it to `collecting`.
      logger.warn('Discharge photo build without a patient', { callflowEvent: 'discharge_photos.build_no_patient', ...ids });
      return;
    }
    try {
      const chart = await ports.chart(building.patientId);
      facts = await withTimeout(
        buildFactsForPacket(
          {
            patient: { id: patient.id, firstName: patient.firstName, lastName: patient.lastName, caseContext: patient.caseContext },
            pageTexts,
            chart,
            now,
          },
          ports
        ),
        EXTRACTION_TIMEOUT_MS,
        'extraction_timeout'
      );
    } catch (error) {
      const resets = (building.events ?? []).filter((e) => e?.code === 'build_stale_reset').length;
      logger.warn('Discharge photo facts build failed', {
        callflowEvent: 'discharge_photos.facts_failed',
        ...ids,
        code: errorCode(error),
        staleResets: resets,
      });
      // Transient: leave it `reading` so the stale reset retries it. After
      // repeated resets it is finished as `failed` (a person takes a look).
      if (resets < MAX_BUILD_STALE_RESETS) return;
      const failed: BuildOutcome = {
        status: 'failed',
        facts: null,
        identityCheck: null,
        conflictsCount: 0,
        qualityIssues: qualityIssuesOf(pages),
        reason: null,
      };
      await finishAndFollowUp(ctx, building, failed, null, pages.length);
      return;
    }
  }

  const decided = decideBuildOutcome({
    pages: pages.map(pageSummary),
    facts,
    lastBuildOutcome: building.lastBuildOutcome,
  });
  const outcome: BuildOutcome = {
    status: decided.status,
    facts: facts?.facts ?? null,
    identityCheck: facts?.identityCheck ?? null,
    conflictsCount: facts?.conflictsCount ?? 0,
    qualityIssues: qualityIssuesOf(pages),
    reason: decided.reason,
  };
  await finishAndFollowUp(ctx, building, outcome, facts, textPages.length);
}

async function finishAndFollowUp(
  ctx: PassContext,
  building: DischargePhotoPacket,
  outcome: BuildOutcome,
  facts: BuildFactsResult | null,
  pagesRead: number
): Promise<void> {
  const { ports } = ctx;
  const ids = { packetId: building.id, patientId: building.patientId };
  const finished = await finishPacketBuild(building.id, building.version, outcome, ports);
  if (!finished.ok) {
    // A page arrived mid-build (or another pass won): drop this result; the next pass rebuilds.
    logger.info('Discharge photo build dropped', { callflowEvent: 'discharge_photos.build_dropped', ...ids, reason: finished.reason });
    return;
  }
  const packet = finished.packet;
  ctx.summary.built[outcome.status] += 1;
  logger.info('Discharge photo packet built', {
    callflowEvent: 'discharge_photos.built',
    ...ids,
    status: outcome.status,
    reason: outcome.reason ?? null,
    pages: pagesRead,
    usable: facts?.usableCount ?? 0,
    conflicts: facts?.conflictsCount ?? 0,
    suspicious: facts?.suspiciousDropped ?? 0,
  });

  // 4.1 care-team items + one notification
  for (const item of careTeamItemsFor(outcome, facts)) {
    try {
      await raiseDischargePhotoCareTeamItem(
        {
          patientId: packet.patientId,
          organizationId: packet.organizationId,
          packetId: packet.id,
          reason: item.reason,
          conflictsCount: item.conflictsCount,
        },
        ports
      );
    } catch {
      // raiseDischargePhotoCareTeamItem never throws; belt and braces.
    }
  }
  try {
    await notifyDischargePhotoOutcome(
      {
        patientId: packet.patientId,
        organizationId: packet.organizationId,
        packetId: packet.id,
        status: outcome.status,
        pages: pagesRead,
      },
      ports
    );
  } catch {
    // never throws
  }

  // 4.2 dashboard
  try {
    ports.emit({
      type: 'discharge_photo:update',
      patientId: packet.patientId,
      organizationId: packet.organizationId,
      packetId: packet.id,
      status: packet.status,
    });
  } catch {
    // fire and forget
  }

  // 4.3 / 4.4
  try {
    await followUp(ctx, packet, { fromBuild: true });
  } catch (error) {
    logger.warn('Discharge photo follow-up errored', { callflowEvent: 'discharge_photos.followup_error', ...ids, error: errorCode(error) });
  }
}

/** The care-team items one build raises (plan 3.5 step 4.1). */
export function careTeamItemsFor(
  outcome: Pick<BuildOutcome, 'status' | 'reason'>,
  facts: Pick<BuildFactsResult, 'conflictsCount' | 'suspiciousDropped' | 'identityNote'> | null
): Array<{ reason: CareTeamReason; conflictsCount?: number }> {
  const items: Array<{ reason: CareTeamReason; conflictsCount?: number }> = [];
  const suspicious = (facts?.suspiciousDropped ?? 0) > 0;
  switch (outcome.status) {
    case 'held':
      items.push({ reason: 'name_mismatch' });
      if (suspicious) items.push({ reason: 'suspicious_text' });
      break;
    case 'failed':
      items.push({ reason: outcome.reason === 'not_paperwork' ? 'not_paperwork' : 'unreadable' });
      if (suspicious) items.push({ reason: 'suspicious_text' });
      break;
    case 'needs_retake':
      if (suspicious) items.push({ reason: 'suspicious_text' });
      break;
    case 'ready':
      if ((facts?.conflictsCount ?? 0) > 0) items.push({ reason: 'chart_conflict', conflictsCount: facts?.conflictsCount ?? 0 });
      if (suspicious) items.push({ reason: 'suspicious_text' });
      if (facts?.identityNote === 'mrn_differs') items.push({ reason: 'mrn_differs' });
      break;
    default:
      break;
  }
  return items;
}

// ----------------------------------------------------------------------------
// Steps 4.3 + 4.4: live call or follow-up text
// ----------------------------------------------------------------------------

function followupOutcomeOf(packet: DischargePhotoPacket): FollowupOutcome | null {
  switch (packet.status) {
    case 'ready':
      return 'ready';
    case 'needs_retake':
      return packet.lastBuildOutcome === 'heic' ? 'heic' : 'needs_retake';
    case 'held':
      return 'held';
    case 'failed':
      return packet.lastBuildOutcome === 'not_paperwork' ? 'not_paperwork' : 'failed';
    default:
      return null;
  }
}

function normalizeTopic(topic: string | null | undefined): PhotoTopic | null {
  return typeof topic === 'string' && (PHOTO_TOPICS as readonly string[]).includes(topic) ? (topic as PhotoTopic) : null;
}

async function followUp(ctx: PassContext, packet: DischargePhotoPacket, opts: { fromBuild: boolean }): Promise<void> {
  const { ports } = ctx;
  const ids = { packetId: packet.id, patientId: packet.patientId };
  const outcome = followupOutcomeOf(packet);
  if (!outcome) return;
  const version = packet.version;

  // 4.3 A live call delivers the news; no text.
  if (await hasLiveCall(ctx, packet.patientId)) {
    if (!opts.fromBuild) {
      // step 5: still on the call. Keep waiting, unless the call never claimed
      // the notice within 90 s of the build: it could not deliver it, so text.
      if (!isUnclaimedOnCall(packet, ports.now())) return;
      logger.info('Discharge photo follow-up not claimed by the call', {
        callflowEvent: 'discharge_photos.followup_call_unclaimed',
        ...ids,
      });
    } else {
      const deferred = await setFollowupResult(packet.id, version, { status: 'deferred_live_call' }, ports);
      if (!deferred) return;
      ctx.summary.followupsDeferred += 1;
      try {
        ctx.summary.liveDeliveries += ports.liveDelivery(packet.patientId) || 0;
      } catch {
        // the call's watcher polls anyway
      }
      try {
        // One pass right after the fallback window, in case the call never claims it.
        ports.kick(packet.patientId, LIVE_NOTICE_UNCLAIMED_FALLBACK_MS + 1000);
      } catch {
        // the interval pass picks it up anyway
      }
      logger.info('Discharge photo follow-up deferred to the call', { callflowEvent: 'discharge_photos.followup_deferred_call', ...ids });
      return;
    }
  }

  // 4.4 The follow-up text. On the deferred / fallback path the claim also
  // requires that no call has claimed or spoken the notice, so a text never
  // races a notice a call has taken (a claim abandoned by a crashed process
  // stops blocking after LIVE_NOTICE_ABANDONED_MS).
  const claimed = opts.fromBuild
    ? await claimFollowup(packet.id, version, ports)
    : await claimFollowup(packet.id, version, ports, {
        requireNoLiveClaim: true,
        liveClaimAbandonedBefore: new Date(ports.now().getTime() - LIVE_NOTICE_ABANDONED_MS),
      });
  if (!claimed) return;

  const setResult = async (r: { status: FollowupStatus; text?: string; factCount?: number; answeredQuestion?: boolean }) => {
    const ok = await setFollowupResult(packet.id, version, r, ports);
    if (!ok) {
      logger.info('Discharge photo follow-up result dropped', { callflowEvent: 'discharge_photos.followup_stale', ...ids, status: r.status });
    }
    return ok;
  };

  const facts = usableFacts(packet);
  const usableCount = facts.length;

  // A ready rebuild after more pages texts only when it adds something
  // (plan 3.5 step 4.4). A notice spoken on a call for a ready packet counts
  // as a prior follow-up too, and the call covered the question. When nothing
  // is new but the patient was told "I'm reading your paperwork now" after the
  // last follow-up, the promised text still comes, as the summary.
  let summaryOnly = false;
  const prior = priorFollowup(packet);
  if (packet.status === 'ready' && prior) {
    const previous = packet.followupFactCount ?? 0;
    // A topic-only request (no words of the question) is still an open question.
    const openQuestion = !prior.onCall && !!(packet.pendingQuestion || packet.questionTopic) && !packet.questionAnsweredAt;
    if (!(usableCount > previous || openQuestion)) {
      const ackAt = ms(packet.lastAckAt);
      if (ackAt === null || ackAt <= prior.at) {
        await setResult({ status: 'not_needed' });
        return;
      }
      summaryOnly = true;
    } else if (prior.onCall && !packet.questionAnsweredAt && (packet.pendingQuestion || packet.questionTopic)) {
      // New facts after a spoken answer: the question was covered on the call,
      // so the text is the summary, not the answer again.
      summaryOnly = true;
    }
  }

  const now = ports.now();
  const lastPageAt = ms(packet.lastPageAt) ?? ms(packet.factsBuiltAt) ?? now.getTime();
  const age = now.getTime() - lastPageAt;
  if (age > LATE_FOLLOWUP_GIVE_UP_MS) {
    await setResult({ status: 'skipped_late' });
    logger.info('Discharge photo follow-up too late', { callflowEvent: 'discharge_photos.followup_late', ...ids });
    return;
  }
  if (age > REPLY_WINDOW_MS) {
    // Not a reply any more: the outreach hold and the send window apply.
    let hold = false;
    let inWindow = true;
    try {
      hold = await ports.outreachHold();
    } catch {
      hold = true;
    }
    if (!hold) {
      try {
        inWindow = insideSendWindow(now, await ports.timeZone(packet.patientId));
      } catch {
        inWindow = false;
      }
    }
    if (hold || !inWindow) {
      // Already waiting: only release the claim, so a quiet night adds no events.
      if (packet.followupStatus !== 'waiting' && (await setResult({ status: 'waiting' }))) {
        ctx.summary.followupsDeferred += 1;
      }
      await releaseFollowup(packet.id, version, ports);
      logger.info('Discharge photo follow-up waiting', {
        callflowEvent: 'discharge_photos.followup_waiting',
        ...ids,
        reason: hold ? 'outreach_hold' : 'send_window',
      });
      return;
    }
  }

  const patient = await loadPatient(ctx, packet.patientId);
  if (!patient) {
    await setResult({ status: 'failed' });
    return;
  }

  const answered = !!packet.questionAnsweredAt || summaryOnly;
  const composed = await composeDischargePhotoFollowup(
    {
      outcome,
      language: toLanguage(patient.language),
      pendingQuestion: answered ? null : packet.pendingQuestion ?? null,
      topic: answered ? null : normalizeTopic(packet.questionTopic),
      facts,
      issues: Array.isArray(packet.qualityIssues) ? packet.qualityIssues : [],
    },
    ports
  );

  const sent = await sendDischargePhotoText(
    {
      patient: { id: patient.id, phone: patient.phone, organizationId: patient.organizationId, optOutAt: patient.optOutAt },
      body: composed.text,
      kind: 'followup',
      reply: age <= REPLY_WINDOW_MS,
    },
    ports
  );

  if (sent === 'sent') {
    // Only a `ready` text delivers facts or an answer. A held / retake /
    // failed / not-paperwork / HEIC text records neither, so a later release
    // or rebuild to `ready` still answers (plan 3.5 step 4.4).
    await setResult(
      outcome === 'ready'
        ? { status: 'sent', text: composed.text, factCount: usableCount, answeredQuestion: !summaryOnly && composed.answeredQuestion }
        : { status: 'sent', text: composed.text }
    );
    ctx.summary.followupsSent += 1;
  } else {
    await setResult({ status: sent === 'timeout' ? 'failed' : sent });
  }
  logger.info('Discharge photo follow-up', {
    callflowEvent: 'discharge_photos.followup',
    ...ids,
    outcome,
    result: sent,
    source: composed.source,
    answered: composed.answeredQuestion,
  });
}

/**
 * Deferred to a live call (or already waiting for the hold or the send window
 * after that fallback) that never claimed or spoke the notice within
 * LIVE_NOTICE_UNCLAIMED_FALLBACK_MS of the build.
 */
export function isUnclaimedOnCall(
  packet: Pick<DischargePhotoPacket, 'followupStatus' | 'liveNoticeClaimedAt' | 'liveNoticeSpokenAt' | 'factsBuiltAt' | 'reviewedAt'>,
  now: Date
): boolean {
  if (packet.followupStatus !== 'deferred_live_call' && packet.followupStatus !== 'waiting') return false;
  if (packet.liveNoticeClaimedAt || packet.liveNoticeSpokenAt) return false;
  const builtAt = ms(packet.factsBuiltAt);
  if (builtAt === null) return false;
  // A care-team release during the call gives the call its own window.
  const reviewedAt = ms(packet.reviewedAt);
  const since = reviewedAt !== null && reviewedAt > builtAt ? reviewedAt : builtAt;
  return now.getTime() - since >= LIVE_NOTICE_UNCLAIMED_FALLBACK_MS;
}

/**
 * The packet's last delivered follow-up before this build: a sent text
 * (`last_followup_at`), or a notice spoken on a call for a `ready` packet
 * (`delivered_on_call`, or a `live_notice_spoken` event from `ready`; a
 * rebuild clears the status but the event stays). Null when there was none.
 */
export function priorFollowup(
  packet: Pick<DischargePhotoPacket, 'lastFollowupAt' | 'followupStatus' | 'liveNoticeSpokenAt' | 'events'>
): { at: number; onCall: boolean } | null {
  const textAt = ms(packet.lastFollowupAt);
  let spokenAt: number | null = null;
  if (packet.followupStatus === 'delivered_on_call') {
    spokenAt = ms(packet.liveNoticeSpokenAt) ?? textAt ?? 0;
  }
  for (const e of Array.isArray(packet.events) ? packet.events : []) {
    if (e?.code !== 'live_notice_spoken' || e.from !== 'ready') continue;
    const at = ms(e.at);
    if (at !== null && (spokenAt === null || at > spokenAt)) spokenAt = at;
  }
  if (textAt === null && spokenAt === null) return null;
  if (spokenAt !== null && (textAt === null || spokenAt >= textAt)) return { at: spokenAt, onCall: true };
  return { at: textAt as number, onCall: false };
}

// ----------------------------------------------------------------------------
// Step 5: deferred follow-ups
// ----------------------------------------------------------------------------

async function deferredFollowups(ctx: PassContext): Promise<void> {
  const { ports } = ctx;
  let rows: DischargePhotoPacket[] = [];
  try {
    rows = await ports.packets.listDeferredFollowups(ports.now(), DEFERRED_PER_PASS);
  } catch (error) {
    logger.warn('Discharge photo deferred list failed', {
      callflowEvent: 'discharge_photos.deferred_list_failed',
      error: errorCode(error),
    });
    return;
  }
  for (const packet of rows) {
    if (!timeLeft(ctx)) break;
    if (packet.followupClaimedAt || packet.liveNoticeSpokenAt) continue;
    if (packet.followupStatus !== 'deferred_live_call' && packet.followupStatus !== 'waiting') continue;
    try {
      await followUp(ctx, packet, { fromBuild: false });
    } catch (error) {
      logger.warn('Discharge photo deferred follow-up errored', {
        callflowEvent: 'discharge_photos.followup_error',
        packetId: packet.id,
        patientId: packet.patientId,
        error: errorCode(error),
      });
    }
  }
}
